// L3 — GEB
// Input: Same-origin /api/gekiso-rooms/:id requests with a per-seat bearer secret.
// Output: Current round, seats, primary and alternate checkpoints, paused-team checks, frozen alternate sources, and host inputs bound to a run.
// Pos: [Map](L2.md); one SQLite Durable Object owns each room and expires it after 24 idle hours.
// Effects/Dependencies: Reads bounded JSON bodies, persists seats and results in Durable Object storage, and schedules expiry.
import { DurableObject } from "cloudflare:workers";
import { readTeamBody, teamSameOrigin } from "./team-inventory";
import { rewardRoomSearchStrategy, roomAlternateIdHeader, roomSearchStrategyHeader, type RoomSearchStrategy,
  type RoomSettings } from "../src/lib/team-builder/room-settings";
import {
  ownedFormation, sameRoomFormation, validCurrentVerification, validRoomDifficulties, validRoomMissions, validRoomPlayer,
  validRoomResult, validRoomSettings, type CurrentCheck, type RoomResultPayload, type SeatFormation,
} from "./gekiso-room-payload";

const DAY = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;
const METHODS: Record<string, string> = {
  "": "GET",
  create: "POST",
  join: "POST",
  seat: "PUT",
  submission: "GET",
  inputs: "GET",
  settings: "POST",
  "next-round": "POST",
  start: "POST",
  progress: "PUT",
  "alternate-start": "POST",
  "alternate-progress": "PUT",
  "pause-search": "POST",
  "resume-search": "POST",
  "check-current": "POST",
  "check-current-result": "PUT",
  leave: "POST",
};
const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "private, no-store", Vary: "Authorization" } });
const fail = (status: number, code: string, message: string) => json({ error: { code, message } }, status);
const invalid = () => fail(400, "invalid_body", "Invalid room payload");
const missing = () => fail(404, "room_missing", "Room no longer exists");
const staleRun = () => fail(409, "stale_run", "Room inputs or run changed");
const alternateUnavailable = () => fail(409, "alternate_unavailable", "No alternate search is available for this run");

function route(request: Request) {
  const path = new URL(request.url).pathname.split("/");
  if (path[1] !== "api" || path[2] !== "gekiso-rooms" || path.length > 5) return null;
  const roomId = path[3] ?? "";
  const action = path[4] ?? "";
  return UUID.test(roomId) && Object.hasOwn(METHODS, action) ? { roomId, action } : null;
}

export async function handleGekisoRoom(request: Request, env: Env): Promise<Response> {
  const target = route(request);
  if (!target) return missing();
  if (!teamSameOrigin(request)) return fail(403, "cross_origin_request", "Use the same-origin room endpoint");
  if (new URL(request.url).search) return fail(400, "invalid_query", "Room credentials belong in headers");
  if (request.method !== METHODS[target.action]) return fail(405, "method_not_allowed", "Method not allowed");
  const token = request.headers.get("Authorization")?.slice("Bearer ".length) ?? "";
  if (!request.headers.get("Authorization")?.startsWith("Bearer ") || !UUID.test(token))
    return fail(401, "invalid_seat", "Seat credential required");
  let body: Body = {};
  if (request.method !== "GET") {
    const decoded = await readTeamBody(request);
    if (!decoded.ok) return decoded.response;
    body = decoded.body;
  } else if (target.action === "inputs") {
    const searchStrategy = request.headers.get(roomSearchStrategyHeader);
    if (searchStrategy !== null) body.searchStrategy = searchStrategy;
    const alternateId = request.headers.get(roomAlternateIdHeader);
    if (alternateId !== null) body.alternateId = alternateId;
  }
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const digest = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
  return env.GEKISO_ROOMS.getByName(target.roomId).handle(target.roomId, target.action, digest, body);
}

type RunRow = { work: number; complete: number; result: string | null };
type RoomRow = RunRow & {
  settings: string;
  round: number;
  difficulties: string | null;
  revision: number;
  expires: number;
  closed: number;
  run: string | null;
  search_strategy: RoomSearchStrategy | null;
  alternate_run: string | null;
  alternate_work: number;
  alternate_complete: number;
  alternate_result: string | null;
  alternate_source: string | null;
};
type SeatRow = { id: number; version: number };
type AlternateSource = {
  id: string;
  work: number;
  epoch: number;
  checkId: string;
  teams: SeatFormation[];
};
type Kind = "primary" | "alternate";
type ControlRow = { kind: Kind; epoch: number; state: "active" | "paused"; check_data: string | null };
type Body = Record<string, unknown>;
const only = (body: Body, ...keys: string[]) =>
  Object.keys(body).length === keys.length && keys.every((key) => Object.hasOwn(body, key));

const advancesRun = (current: RunRow, work: number, complete: boolean) =>
  !current.complete && (work > current.work || (work === current.work && (complete || current.result === null)));
const supportsRewardStrategy = ({ objective }: RoomSettings) => objective === "eventPoints" || objective === "eventBadges";
const checkable = (result: RoomResultPayload) => result.phase !== "verification" && result.phase !== "complete" &&
  !result.verificationSamples && !!result.gradeEvidence?.search && !!result.teams;

export class GekisoRoom extends DurableObject<Env> {
  private get sql() {
    return this.ctx.storage.sql;
  }
  private schemaReady = false;

  private ensureSchema(create: boolean) {
    if (this.schemaReady) return true;
    if (!create && !this.sql.exec("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='room'").toArray().length)
      return false;
    this.sql.exec(`CREATE TABLE IF NOT EXISTS room (
      id INTEGER PRIMARY KEY CHECK(id=1), settings TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      expires INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0,
      run TEXT, work INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0, result TEXT, search_strategy TEXT)`);
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS seats (id INTEGER PRIMARY KEY, digest TEXT UNIQUE NOT NULL, version INTEGER NOT NULL DEFAULT 0, player TEXT, needs_confirmation INTEGER NOT NULL DEFAULT 0, uses_room_boost INTEGER NOT NULL DEFAULT 0)",
    );
    this.sql.exec("CREATE TABLE IF NOT EXISTS departed (digest TEXT PRIMARY KEY, left_at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS round_config (id INTEGER PRIMARY KEY CHECK(id=1), number INTEGER NOT NULL, difficulties TEXT NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS alternate_run (
      run TEXT PRIMARY KEY, work INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0, result TEXT, source TEXT)`);
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('alternate_run') WHERE name='source'").toArray().length) {
      this.sql.exec("ALTER TABLE alternate_run ADD COLUMN source TEXT");
    }
    this.sql.exec(`CREATE TABLE IF NOT EXISTS search_control (
      kind TEXT PRIMARY KEY, epoch INTEGER NOT NULL, state TEXT NOT NULL, check_data TEXT)`);
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('room') WHERE name='search_strategy'").toArray().length) {
      this.sql.exec("ALTER TABLE room ADD COLUMN search_strategy TEXT");
    }
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('seats') WHERE name='needs_confirmation'").toArray().length) {
      this.sql.exec("ALTER TABLE seats ADD COLUMN needs_confirmation INTEGER NOT NULL DEFAULT 0");
      this.sql.exec("DROP INDEX IF EXISTS seats_status");
    }
    if (!this.sql.exec("SELECT 1 FROM pragma_table_info('seats') WHERE name='uses_room_boost'").toArray().length) {
      this.sql.exec("ALTER TABLE seats ADD COLUMN uses_room_boost INTEGER NOT NULL DEFAULT 0");
      // Older clients sent the resolved boost even when the player followed the room default.
      this.sql.exec(`UPDATE seats SET uses_room_boost=1 WHERE player IS NOT NULL AND
        (SELECT json_type(settings, '$.event') FROM room) IS NOT NULL AND
        (json_type(player, '$.boost') IS NULL OR json_extract(player, '$.boost') =
         (SELECT json_extract(settings, '$.event.boost') FROM room))`);
    }
    // Poll the submitted difficulty without reading or parsing up to five full inventories each time.
    this.sql.exec("CREATE INDEX IF NOT EXISTS seats_status ON seats(id, version, json_extract(player, '$.difficulty'), needs_confirmation)");
    this.schemaReady = true;
    return true;
  }

  private room() {
    return this.sql.exec<RoomRow>(
      `SELECT room.*, COALESCE(round_config.number, 1) AS round, round_config.difficulties,
       alternate_run.run AS alternate_run, COALESCE(alternate_run.work, 0) AS alternate_work,
       COALESCE(alternate_run.complete, 0) AS alternate_complete, alternate_run.result AS alternate_result,
       alternate_run.source AS alternate_source
       FROM room LEFT JOIN round_config USING(id) LEFT JOIN alternate_run ON alternate_run.run=room.run`,
    ).toArray()[0];
  }
  private seats() {
    return this.sql.exec<SeatRow & { difficulty: number | null; ready: number }>(
      "SELECT id, version, json_extract(player, '$.difficulty') AS difficulty, version > 0 AND needs_confirmation=0 AS ready FROM seats INDEXED BY seats_status ORDER BY id",
    ).toArray();
  }
  private invalidate() {
    this.sql.exec("DELETE FROM alternate_run");
    this.sql.exec("DELETE FROM search_control");
    this.sql.exec("UPDATE room SET revision=revision+1, run=NULL, work=0, complete=0, result=NULL, search_strategy=NULL");
  }
  private clear() {
    this.sql.exec("DELETE FROM room");
    this.sql.exec("DELETE FROM seats");
    this.sql.exec("DELETE FROM departed");
    this.sql.exec("DELETE FROM round_config");
    this.sql.exec("DELETE FROM alternate_run");
    this.sql.exec("DELETE FROM search_control");
  }
  private view(roomId: string, seatId: number) {
    const row = this.room()!;
    const settings: RoomSettings = JSON.parse(row.settings);
    const newRunSearchStrategy = supportsRewardStrategy(settings) ? rewardRoomSearchStrategy : undefined;
    const controls = row.run ? this.sql.exec<ControlRow>("SELECT * FROM search_control").toArray() : [];
    const checkpointControl = (kind: Kind) => {
      const control = controls.find(c => c.kind === kind);
      return control && {
        searchControl: { epoch: control.epoch, state: control.state },
        ...(control.check_data ? { currentCheck: JSON.parse(control.check_data) } : {}),
      };
    };
    return json({
      roomId,
      settings,
      seatId,
      host: seatId === 1,
      revision: row.revision,
      round: row.round,
      seats: this.seats().map(({ id, version, difficulty, ready }) => ({ id, version, difficulty, ready: !!ready })),
      newRunSearchStrategy,
      run: row.run
        ? {
            id: row.run,
            revision: row.revision,
            work: row.work,
            complete: !!row.complete,
            result: row.result ? JSON.parse(row.result) : null,
            searchStrategy: row.search_strategy ?? undefined,
            ...checkpointControl("primary"),
            ...(row.alternate_run !== null ? { alternate: {
              work: row.alternate_work,
              complete: !!row.alternate_complete,
              result: row.alternate_result ? JSON.parse(row.alternate_result) : null,
              ...(row.alternate_source ? { source: JSON.parse(row.alternate_source) } : {}),
              ...checkpointControl("alternate"),
            } } : {}),
          }
        : null,
      expiresAt: row.expires,
    });
  }

  override async alarm() {
    await this.ctx.blockConcurrencyWhile(async () => {
      if (!this.ensureSchema(false)) return;
      const row = this.room();
      if (!row || row.expires <= Date.now()) {
        await this.ctx.storage.deleteAll();
        this.schemaReady = false;
      } else await this.ctx.storage.setAlarm(row.expires);
    });
  }

  async handle(roomId: string, action: string, digest: string, body: Body) {
    // Arm cleanup before creation. A lost response or storage error can safely repeat this call.
    if (action === "create") {
      if (!only(body, "settings") || !validRoomSettings(body.settings)) return invalid();
      if (body.settings.targetSeatId !== undefined && body.settings.targetSeatId !== 1) return invalid();
      if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + DAY);
    }
    if (!this.ensureSchema(action === "create")) return action === "leave" ? json({ left: true }) : missing();
    return this.ctx.storage.transactionSync(() => this.apply(roomId, action, digest, body));
  }

  private controlSearch(roomId: string, action: string, body: Body, runKeys: string[], kind: Kind, current: RunRow,
    control: ControlRow | undefined, settings: RoomSettings): Response {
    const report = action === "check-current-result";
    const resume = action === "resume-search";
    const keys = [...runKeys, "kind", ...(resume ? [] : ["work"]), ...(report ? ["checkId", "verification"] : [])];
    if (!only(body, ...keys) || (!resume && (typeof body.work !== "number" || !Number.isSafeInteger(body.work) || body.work < 0)) ||
        (report && (typeof body.checkId !== "string" || !UUID.test(body.checkId)))) return invalid();

    const epoch = control?.epoch ?? 0;
    const expected = body.searchEpoch ?? 0;
    const view = () => this.view(roomId, 1);
    if (resume || action === "pause-search") {
      const state = resume ? "active" : "paused";
      if (!resume && (body.work as number) > current.work) return staleRun();
      if (control?.state === state && (expected === epoch || expected === epoch - 1)) return view();
      if (expected !== epoch) return staleRun();
      if (resume) {
        if (!control) return staleRun();
        if (kind === "primary" && this.sql.exec("DELETE FROM alternate_run WHERE source IS NOT NULL").rowsWritten)
          this.sql.exec("DELETE FROM search_control WHERE kind='alternate'");
        const check: CurrentCheck | null = control.check_data && JSON.parse(control.check_data);
        this.sql.exec("UPDATE search_control SET epoch=epoch+1, state='active', check_data=? WHERE kind=?",
          check?.verification ? control.check_data : null, kind);
      } else {
        const result: RoomResultPayload | null = current.result && JSON.parse(current.result);
        if (current.complete || !settings.gradeRequirement || !result || !checkable(result)) return view();
        this.sql.exec(`INSERT INTO search_control(kind,epoch,state) VALUES(?,1,'paused')
          ON CONFLICT(kind) DO UPDATE SET epoch=epoch+1, state='paused'`, kind);
      }
      return view();
    }

    if (control?.state !== "paused" || expected !== epoch || current.work !== body.work) return staleRun();
    const check: CurrentCheck | null = control.check_data && JSON.parse(control.check_data);
    if (report) {
      if (!check || check.work !== current.work || body.checkId !== check.id) return staleRun();
      if (!validCurrentVerification(body.verification, check.searchRewards)) return invalid();
      if (check.verification) return view();
      check.verification = body.verification;
      this.sql.exec("UPDATE search_control SET check_data=? WHERE kind=?", JSON.stringify(check), kind);
    } else {
      if (check?.work === current.work) return view();
      const result: RoomResultPayload = JSON.parse(current.result!);
      const searchRewards = result.teams!.map(t => t.reward!);
      const boosts = this.sql.exec<{ boost: number }>(
        "SELECT COALESCE(json_extract(player,'$.boost'),?) AS boost FROM seats ORDER BY id", settings.event!.boost,
      ).toArray();
      if (searchRewards.some((reward, index) => reward.boost !== boosts[index]!.boost)) return invalid();
      const started: CurrentCheck = {
        id: crypto.randomUUID(), work: current.work, search: result.gradeEvidence!.search!, searchRewards, verification: null,
      };
      this.sql.exec("UPDATE search_control SET check_data=? WHERE kind=?", JSON.stringify(started), kind);
    }
    return view();
  }

  private startAlternate(roomId: string, room: RoomRow, settings: RoomSettings, body: Body, runKeys: string[]) {
    const requirement = settings.gradeRequirement;
    const result: RoomResultPayload | null = room.result && JSON.parse(room.result);
    if (!result?.teams || !requirement) return alternateUnavailable();
    const fromPause = only(body, ...runKeys, "sourceWork", "sourceEpoch", "sourceCheckId");
    if (!fromPause && !only(body, ...runKeys)) return invalid();
    if (room.complete) {
      if (fromPause) return staleRun();
      const verification = result.gradeEvidence?.verification;
      if (!verification || verification.hits * 100 >= verification.total * requirement.minimumRatePercent)
        return alternateUnavailable();
      this.sql.exec("INSERT OR IGNORE INTO alternate_run(run) VALUES(?)", room.run);
    } else {
      if (!fromPause) return alternateUnavailable();
      const control = this.sql.exec<ControlRow>("SELECT * FROM search_control WHERE kind='primary'").toArray()[0];
      if (control?.state !== "paused" || !control.check_data ||
          room.work !== body.sourceWork || control.epoch !== body.sourceEpoch) return staleRun();
      const check: CurrentCheck = JSON.parse(control.check_data);
      if (check.id !== body.sourceCheckId || check.work !== room.work) return staleRun();
      if (!check.verification || check.verification.hits * 100 >= check.verification.total * requirement.minimumRatePercent)
        return alternateUnavailable();
      if (!room.alternate_run) {
        const teams = result.teams.map(({ leader, members, snaps }) => ({ leader, members, snaps }));
        const seats = this.sql.exec<{ player: string }>("SELECT player FROM seats ORDER BY id").toArray();
        if (teams.length !== seats.length || teams.some((team, index) => !ownedFormation(team, JSON.parse(seats[index]!.player))))
          return alternateUnavailable();
        const source: AlternateSource = { id: crypto.randomUUID(), work: room.work, epoch: control.epoch, checkId: check.id, teams };
        this.sql.exec("INSERT INTO alternate_run(run, source) VALUES(?,?)", room.run, JSON.stringify(source));
      }
    }
    return this.view(roomId, 1);
  }

  private apply(roomId: string, action: string, digest: string, body: Body): Response {
    const now = Date.now();
    const room = this.room();
    if (room && room.expires <= now) {
      this.clear();
      return fail(410, "room_expired", "Room expired");
    }
    if (action === "create") {
      if (!room) {
        this.sql.exec("INSERT INTO room(id,settings,expires) VALUES(1,?,?)", JSON.stringify(body.settings), now + DAY);
        this.sql.exec("INSERT INTO seats(id,digest) VALUES(1,?)", digest);
        return this.view(roomId, 1);
      }
    }
    if (!room || room.closed) return action === "leave" ? json({ left: true }) : missing();
    let seat = this.sql.exec<SeatRow>("SELECT id,version FROM seats WHERE digest=?", digest).toArray()[0];
    if (action === "create" && seat?.id !== 1) return fail(409, "room_exists", "Room ID already in use");
    if (action === "join") {
      if (!only(body)) return invalid();
      if (!seat) {
        if (this.sql.exec("SELECT 1 FROM departed WHERE digest=?", digest).toArray().length)
          return fail(401, "invalid_seat", "This seat has left the room");
        const seats = this.seats();
        const id = [2, 3, 4, 5].find((n) => !seats.some((s) => s.id === n));
        if (!id) return fail(409, "room_full", "All five seats are occupied");
        this.sql.exec("INSERT INTO seats(id,digest) VALUES(?,?)", id, digest);
        this.invalidate();
        seat = { id, version: 0 };
      }
    }
    if (!seat) {
      if (action === "leave") return json({ left: true });
      return fail(401, "invalid_seat", "Seat credential does not match this room");
    }
    // Coalesce presence writes during short polling. The existing alarm reads the latest expiry.
    if (room.expires < now + DAY - 60_000) this.sql.exec("UPDATE room SET expires=?", now + DAY);
    const settings: RoomSettings = JSON.parse(room.settings);
    if (action === "leave") {
      if (!only(body)) return invalid();
      if (seat.id === 1) {
        this.sql.exec("DELETE FROM seats");
        this.sql.exec("DELETE FROM departed");
        this.sql.exec("UPDATE room SET closed=1");
        this.invalidate();
      } else {
        this.sql.exec("DELETE FROM seats WHERE id=?", seat.id);
        this.sql.exec("INSERT INTO departed VALUES(?,?)", digest, now);
        if (settings.targetSeatId === seat.id) {
          if (settings.event) settings.targetSeatId = null;
          else {
            delete settings.targetSeatId;
            settings.objective = "meanScore";
          }
          this.sql.exec("UPDATE room SET settings=?", JSON.stringify(settings));
        }
        this.invalidate();
      }
      return json({ left: true });
    }
    if (action === "submission") {
      const row = this.sql.exec<{ player: string | null }>("SELECT player FROM seats WHERE id=?", seat.id).one();
      return json({ version: seat.version, player: row.player === null ? null : JSON.parse(row.player) });
    }
    const event = settings.event !== undefined;
    if (action === "settings" || action === "next-round") {
      if (seat.id !== 1) return fail(403, "host_required", "Only the host can configure the room");
      if (body.revision !== room.revision || (action === "settings" && room.run)) return staleRun();
      const { settings: next, availableDifficulties, availableSkillRoleMissions } = body;
      if (!only(body, "revision", "settings", "availableDifficulties", "availableSkillRoleMissions") ||
          !validRoomSettings(next) || !validRoomDifficulties(availableDifficulties) || !validRoomMissions(availableSkillRoleMissions) ||
          !availableDifficulties.includes(next.song.difficulty) || next.server !== settings.server ||
          next.releaseId !== settings.releaseId || next.sourceId !== settings.sourceId ||
          (next.targetSeatId === null && settings.targetSeatId !== null) ||
          (typeof next.targetSeatId === "number" && !this.seats().some(s => s.id === next.targetSeatId))) return invalid();
      const songChanged = next.song.songId !== settings.song.songId;
      const eventChanged = next.event?.eventId !== settings.event?.eventId;
      const boostChanged = next.event?.boost !== settings.event?.boost;
      if (action === "settings" && (songChanged || next.song.difficulty !== settings.song.difficulty)) return invalid();
      this.sql.exec(
        `UPDATE seats SET needs_confirmation=1, version=version+1
         WHERE ? OR (json_extract(player, '$.difficulty') NOT IN (SELECT value FROM json_each(?)))
           OR (? AND uses_room_boost=1)
           OR (? AND json_extract(player, '$.constraints.skillRoleMissions') != ?)`,
        Number(eventChanged), JSON.stringify(availableDifficulties), Number(boostChanged), Number(songChanged),
        JSON.stringify(availableSkillRoleMissions),
      );
      this.sql.exec("UPDATE room SET settings=?", JSON.stringify(next));
      this.sql.exec("INSERT OR REPLACE INTO round_config(id,number,difficulties) VALUES(1,?,?)",
        room.round + Number(action === "next-round"), JSON.stringify(availableDifficulties));
      this.invalidate();
      return this.view(roomId, seat.id);
    }
    if (action === "seat") {
      if (!only(body, "round", "version", "player") && !only(body, "version", "player")) return invalid();
      if ((Object.hasOwn(body, "round") ? body.round : 1) !== room.round) return staleRun();
      if (!Number.isSafeInteger(body.version) || !validRoomPlayer(body.player, event) ||
          (room.difficulties !== null && !(JSON.parse(room.difficulties) as number[]).includes(body.player.difficulty)))
        return invalid();
      const value = JSON.stringify(body.player);
      const usesRoomBoost = Number(event && (body.player.boost === undefined ||
        (body.round === undefined && body.player.boost === settings.event?.boost)));
      const same = this.sql.exec("SELECT 1 FROM seats WHERE id=? AND player=? AND uses_room_boost=? AND needs_confirmation=0",
        seat.id, value, usesRoomBoost).toArray().length > 0;
      if (!same) {
        if (body.version !== seat.version) return fail(409, "stale_seat", "Seat submission changed");
        this.sql.exec("UPDATE seats SET version=version+1, player=?, uses_room_boost=?, needs_confirmation=0 WHERE id=?",
          value, usesRoomBoost, seat.id);
        this.invalidate();
      }
    }
    const controlsSearch = action === "pause-search" || action === "resume-search" ||
      action === "check-current" || action === "check-current-result";
    if (controlsSearch || action === "start" || action === "progress" || action === "inputs" ||
        action === "alternate-start" || action === "alternate-progress") {
      if (seat.id !== 1) return fail(403, "host_required", "Only the host can compute for the room");
      const searchStrategy = room.search_strategy ?? undefined;
      if (action === "inputs") {
        if (!room.run || body.searchStrategy !== searchStrategy) return staleRun();
        const alternateId = body.alternateId;
        if (alternateId !== undefined && (!room.alternate_source || JSON.parse(room.alternate_source).id !== alternateId))
          return staleRun();
        const rows = this.sql.exec<{ id: number; player: string }>("SELECT id, player FROM seats ORDER BY id").toArray();
        const response = json({ revision: room.revision, runId: room.run, searchStrategy, alternateId, players: rows.map(s => JSON.parse(s.player)),
          ...(typeof settings.targetSeatId === "number" ? { targetPlayerIndex: rows.findIndex(s => s.id === settings.targetSeatId) } : {}) });
        if (typeof alternateId === "string") response.headers.set(roomAlternateIdHeader, alternateId);
        return response;
      }
      if (body.revision !== room.revision) return staleRun();
      if (typeof body.runId !== "string" || !UUID.test(body.runId)) return invalid();
      const requestedStrategy = body.searchStrategy;
      if (requestedStrategy !== undefined && requestedStrategy !== rewardRoomSearchStrategy) return invalid();
      const runKeys = requestedStrategy === undefined ? ["revision", "runId"] : ["revision", "runId", "searchStrategy"];
      const seats = this.seats();
      if (action === "start") {
        if (!only(body, ...runKeys) || requestedStrategy && !supportsRewardStrategy(settings)) return invalid();
        if (settings.targetSeatId === null)
          return fail(409, "reward_target_required", "Choose a reward target before starting");
        if (seats.length < 2 || seats.some((s) => !s.ready))
          return fail(409, "seats_not_ready", "At least two submitted seats are required");
        if (!room.run) this.sql.exec("UPDATE room SET run=?, search_strategy=?", body.runId, requestedStrategy ?? null);
        else if (body.runId === room.run && requestedStrategy !== searchStrategy) return staleRun();
      } else {
        if (body.runId !== room.run || requestedStrategy !== searchStrategy) return staleRun();
        if (action === "alternate-start") return this.startAlternate(roomId, room, settings, body, runKeys);
        if (controlsSearch && body.kind !== "primary" && body.kind !== "alternate") return invalid();
        const alternate = action === "alternate-progress" || (controlsSearch && body.kind === "alternate");
        if (alternate && room.alternate_run === null) return alternateUnavailable();
        const source: AlternateSource | null = alternate && room.alternate_source ? JSON.parse(room.alternate_source) : null;
        if (alternate && body.alternateId !== source?.id) return staleRun();
        if (source) runKeys.push("alternateId");
        const kind = alternate ? "alternate" : "primary";
        const current = alternate
          ? { work: room.alternate_work, complete: room.alternate_complete, result: room.alternate_result } : room;
        const control = this.sql.exec<ControlRow>("SELECT * FROM search_control WHERE kind=?", kind).toArray()[0];
        if (Object.hasOwn(body, "searchEpoch")) {
          if (typeof body.searchEpoch !== "number" || !Number.isSafeInteger(body.searchEpoch) || body.searchEpoch < 1)
            return invalid();
          runKeys.push("searchEpoch");
        }
        if (controlsSearch) return this.controlSearch(roomId, action, body, runKeys, kind, current, control, settings);
        if (control?.state === "paused" || body.searchEpoch !== control?.epoch) return staleRun();
        if (
          !only(body, ...runKeys, "work", "complete", "result") ||
          typeof body.work !== "number" ||
          !Number.isSafeInteger(body.work) ||
          body.work < 0 ||
          typeof body.complete !== "boolean" ||
          !validRoomResult(body.result, seats.length, settings, body.complete)
        )
          return invalid();
        if (alternate && body.result.teams) {
          const excluded: SeatFormation[] = source?.teams ?? JSON.parse(room.result!).teams;
          if (sameRoomFormation(excluded, body.result.teams)) return invalid();
        }
        // Retries and two host tabs may report an older checkpoint. Keep the furthest accepted one.
        if (advancesRun(current, body.work, body.complete)) {
          if (control?.check_data) {
            const previous: RoomResultPayload = JSON.parse(current.result!);
            if (body.complete || !checkable(body.result) || !sameRoomFormation(previous.teams!, body.result.teams!))
              this.sql.exec("UPDATE search_control SET check_data=NULL WHERE kind=?", kind);
          }
          this.sql.exec(
            alternate
              ? "UPDATE alternate_run SET work=?, complete=?, result=? WHERE run=?"
              : "UPDATE room SET work=?, complete=?, result=? WHERE run=?",
            body.work,
            Number(body.complete),
            JSON.stringify(body.result),
            body.runId,
          );
        }
      }
    }
    return this.view(roomId, seat.id);
  }
}
