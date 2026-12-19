"use client";

import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { callDrill, failure, type Failure } from "@/client/drill-api";
import {
  clockText, handoffOutcome, leaseStillValid, nextStep, teamRoles,
  type BoardRow, type Contact, type Lease, type Role, type TeamPhase, type TeamRole,
} from "@/client/drill-model";
import type { ActingKey, BusyKey } from "@/client/i18n";
import { panelToken, readLeases, readLeaseView, signInPanel, type PanelSession } from "@/client/panel-session";
import { ErrorNotice } from "./error-notice";
import { GuideBar } from "./guide-bar";
import { useLanguage } from "./language";
import { OfficerPanel } from "./officer-panel";
import { TeamPanel } from "./team-panel";

const roles = ["officer", "team_a", "team_b"] as const satisfies readonly Role[];

interface Drill { eventId: string; endsAt: number; sessions: Partial<Record<Role, PanelSession>> }
export interface TeamState {
  phase: TeamPhase;
  busy: BusyKey | null;
  failure: Failure | null;
  leased: string[];
  completed: string[];
}
export interface OfficerState { rows: BoardRow[] | null; loaded: boolean; refreshing: boolean; failure: Failure | null; acting: ActingKey | null }

type StartResponse = { eventId: string; endsAt: number; panels: Record<Role, { email: string; password: string }> };
type ClaimResponse =
  | { status: "leased"; taskId: string; leaseId: number; expiresAt: number; contact: Contact }
  | { status: "empty"; deferred?: { taskId: string; expiresAt: number } }
  | { status: "ended" | "storage-error" };

const freshTeam = (): TeamState => ({ phase: { kind: "idle" }, busy: null, failure: null, leased: [], completed: [] });
const freshTeams = (): Record<TeamRole, TeamState> => ({ team_a: freshTeam(), team_b: freshTeam() });
const freshOfficer = (): OfficerState => ({ rows: null, loaded: false, refreshing: false, failure: null, acting: null });
const sameLease = (phase: TeamPhase, lease: Lease) =>
  (phase.kind === "leased" || phase.kind === "lost") && phase.lease.taskId === lease.taskId && phase.lease.leaseId === lease.leaseId;
const pause = (ms: number) => new Promise((resume) => setTimeout(resume, ms));
const serverClock = (offset: { current: number }) => Date.now() + offset.current;

export function DrillApp({ hero, details }: { hero: ReactNode; details: ReactNode }) {
  const { t } = useLanguage();
  const [view, setView] = useState<"intro" | "drill">("intro");
  const [drill, setDrill] = useState<Drill | null>(null);
  const [starting, setStarting] = useState(false);
  const [startFailure, setStartFailure] = useState<Failure | null>(null);
  const [teams, setTeams] = useState(freshTeams);
  const [officer, setOfficer] = useState(freshOfficer);
  const [completedBy, setCompletedBy] = useState<Record<string, TeamRole>>({});
  const [now, setNow] = useState(0);
  const [offset, setOffset] = useState(0);

  const drillRef = useRef<Drill | null>(null);
  const teamsRef = useRef(teams);
  const officerRef = useRef(officer);
  const offsetRef = useRef(0);
  const startingRef = useRef(false);
  const settledRef = useRef(new Set<string>());
  const boardSeq = useRef(0);
  const locks = useRef(new Set<Role>());

  const serverNow = now + offset;
  const clock = () => serverClock(offsetRef);
  const absorb = (next: number | null) => {
    if (next === null || next === offsetRef.current) return;
    offsetRef.current = next;
    setOffset(next);
  };
  const updateTeam = (role: TeamRole, change: (team: TeamState) => TeamState) => {
    setTeams((previous) => {
      const next = { ...previous, [role]: change(previous[role]) };
      teamsRef.current = next;
      return next;
    });
  };
  const updateOfficer = (change: (state: OfficerState) => OfficerState) => {
    setOfficer((previous) => {
      const next = change(previous);
      officerRef.current = next;
      return next;
    });
  };
  const current = (eventId: string) => drillRef.current?.eventId === eventId;

  async function refreshBoard() {
    const active = drillRef.current;
    const session = active?.sessions.officer;
    if (!active || !session) return;
    const seq = ++boardSeq.current;
    updateOfficer((state) => ({ ...state, refreshing: true }));
    const token = await panelToken(session);
    const result = token
      ? await callDrill<{ rows: BoardRow[] }>("board", { eventId: active.eventId }, token)
      : { ok: false as const, failure: failure("SESSION_ENDED", 0, null), offset: null };
    absorb(result.offset);
    if (!current(active.eventId) || seq !== boardSeq.current) return;
    updateOfficer((state) => result.ok
      ? { ...state, rows: result.data.rows, loaded: true, refreshing: false, failure: null }
      : { ...state, loaded: true, refreshing: false, failure: result.failure });
  }

  // A returned or expired house should reappear in SQS shortly; retry instead of telling the team "nothing left".
  function expectsReturn() {
    const time = clock();
    const rows = officerRef.current.rows ?? [];
    return rows.some((row) => (row.state === "pending" && !row.needsReview) || (row.state === "leased" && row.expiresAt <= time))
      || teamRoles.some((role) => teamsRef.current[role].phase.kind === "lost");
  }

  async function resolveOutcome(role: TeamRole, lease: Lease) {
    const active = drillRef.current;
    const session = active?.sessions[role];
    if (!active || !session) return;
    const result = await readLeases(session, active.eventId, lease.taskId);
    if (!current(active.eventId)) return;
    updateTeam(role, (team) => {
      if (team.phase.kind !== "lost" || !sameLease(team.phase, lease)) return team;
      return result.ok
        ? { ...team, failure: null, phase: { kind: "lost", lease, outcome: handoffOutcome(result.value, lease, session.accountId, clock()) } }
        : { ...team, failure: result.failure, phase: { kind: "lost", lease, outcome: "unknown" } };
    });
  }

  async function settle(role: TeamRole, lease: Lease) {
    updateTeam(role, (team) => team.phase.kind === "leased" && sameLease(team.phase, lease)
      ? { ...team, busy: null, phase: { kind: "lost", lease, outcome: null } } : team);
    await resolveOutcome(role, lease);
    await refreshBoard();
  }

  async function recheck(role: TeamRole) {
    const active = drillRef.current;
    const session = active?.sessions[role];
    const phase = teamsRef.current[role].phase;
    if (!active || !session) return;
    if (phase.kind === "lost" && phase.outcome !== "taken") return resolveOutcome(role, phase.lease);
    if (phase.kind !== "leased") return;
    const { lease } = phase;
    updateTeam(role, (team) => sameLease(team.phase, lease) && team.phase.kind === "leased"
      ? { ...team, busy: "rechecking", phase: { ...team.phase, contact: null } } : team);
    const result = await readLeaseView(session, active.eventId, lease.taskId);
    if (!current(active.eventId)) return;
    updateTeam(role, (team) => {
      if (team.phase.kind !== "leased" || !sameLease(team.phase, lease)) return team;
      if (!result.ok) return { ...team, busy: null, failure: result.failure };
      if (result.value.contact && leaseStillValid(result.value.leases, lease, clock())) {
        return { ...team, busy: null, failure: null, phase: { kind: "leased", lease, contact: result.value.contact } };
      }
      settledRef.current.add(`${role}:${lease.taskId}:${lease.leaseId}`);
      return { ...team, busy: null, failure: null,
        phase: { kind: "lost", lease, outcome: handoffOutcome(result.value.leases, lease, session.accountId, clock()) } };
    });
  }

  // State updates land on the next render, so a synchronous lock stops a double click from sending twice.
  // Hold it only for the action itself; the follow-up board refresh must not swallow the panel's next click.
  async function locked<T>(role: Role, action: () => Promise<T>): Promise<T | null> {
    if (locks.current.has(role)) return null;
    locks.current.add(role);
    try { return await action(); } finally { locks.current.delete(role); }
  }

  async function claimNext(role: TeamRole) {
    const active = drillRef.current;
    const session = active?.sessions[role];
    if (!active || !session) return;
    updateTeam(role, (team) => ({ ...team, busy: "claiming", failure: null }));
    const token = await panelToken(session);
    if (!token) {
      updateTeam(role, (team) => ({ ...team, busy: null, failure: failure("SESSION_ENDED", 0, null) }));
      return;
    }
    for (let attempt = 0; ; attempt++) {
      const result = await callDrill<ClaimResponse>("claim", { eventId: active.eventId }, token);
      absorb(result.offset);
      if (!current(active.eventId)) return;
      if (!result.ok) {
        updateTeam(role, (team) => ({ ...team, busy: null, failure: result.failure }));
        return;
      }
      const claim = result.data;
      if (claim.status === "leased") {
        const lease = { taskId: claim.taskId, leaseId: claim.leaseId, expiresAt: claim.expiresAt, receivedAt: clock() };
        updateTeam(role, (team) => ({ ...team, busy: null, failure: null, leased: [...team.leased, claim.taskId],
          phase: { kind: "leased", lease, contact: claim.contact } }));
        for (const other of teamRoles) {
          const phase = teamsRef.current[other].phase;
          if (other !== role && phase.kind === "lost" && phase.lease.taskId === claim.taskId) void resolveOutcome(other, phase.lease);
        }
        void refreshBoard();
        return;
      }
      if (claim.status === "empty") {
        if (!claim.deferred && attempt < 4 && expectsReturn()) {
          updateTeam(role, (team) => ({ ...team, busy: "waitingReturn" }));
          await pause(1_200);
          continue;
        }
        updateTeam(role, (team) => ({ ...team, busy: null, phase: { kind: "empty", deferred: claim.deferred ?? null } }));
        void refreshBoard();
        return;
      }
      updateTeam(role, (team) => ({ ...team, busy: null,
        failure: failure(claim.status === "ended" ? "DRILL_ENDED" : "DATABASE_WRITE_FAILED", 200, result.requestId) }));
      return;
    }
  }

  async function complete(role: TeamRole, report: string): Promise<boolean> {
    const active = drillRef.current;
    const session = active?.sessions[role];
    const phase = teamsRef.current[role].phase;
    if (!active || !session || phase.kind !== "leased") return false;
    const { lease } = phase;
    updateTeam(role, (team) => ({ ...team, busy: "completing", failure: null }));
    const token = await panelToken(session);
    const result = token
      ? await callDrill<{ status: string }>("complete", { eventId: active.eventId, taskId: lease.taskId, leaseId: lease.leaseId, report }, token)
      : { ok: false as const, failure: failure("SESSION_ENDED", 0, null), offset: null };
    absorb(result.offset);
    if (!current(active.eventId)) return false;
    if (result.ok) {
      settledRef.current.add(`${role}:${lease.taskId}:${lease.leaseId}`);
      setCompletedBy((map) => ({ ...map, [lease.taskId]: role }));
      updateTeam(role, (team) => ({ ...team, busy: null, completed: [...team.completed, lease.taskId],
        phase: { kind: "completed", lease, report } }));
    } else {
      updateTeam(role, (team) => ({ ...team, busy: null, failure: result.failure }));
    }
    void refreshBoard();
    return result.ok;
  }

  async function officerAct(label: ActingKey, action: "return" | "adopt", body: Record<string, string>) {
    const active = drillRef.current;
    const session = active?.sessions.officer;
    if (!active || !session) return;
    updateOfficer((state) => ({ ...state, acting: label, failure: null }));
    const token = await panelToken(session);
    const result = token
      ? await callDrill(action, { eventId: active.eventId, ...body }, token)
      : { ok: false as const, failure: failure("SESSION_ENDED", 0, null), offset: null };
    absorb(result.offset);
    if (!current(active.eventId)) return;
    updateOfficer((state) => ({ ...state, acting: null, failure: result.ok ? null : result.failure }));
    if (result.ok) void refreshBoard();
  }

  // Ends this tab's previous drill so a repeated press never holds two queue slots.
  async function endPrevious(previous: Drill): Promise<boolean> {
    const officerSession = previous.sessions.officer;
    if (previous.endsAt <= clock() || !officerSession) return true;
    const token = await panelToken(officerSession);
    if (!token) return true;
    const result = await callDrill("end", { eventId: previous.eventId }, token);
    absorb(result.offset);
    if (result.ok || [401, 403, 410].includes(result.failure.status)) return true;
    setStartFailure(result.failure);
    return false;
  }

  async function start() {
    if (startingRef.current) return;
    startingRef.current = true;
    setStarting(true);
    setStartFailure(null);
    setView("drill");
    try {
      const previous = drillRef.current;
      if (previous && !(await endPrevious(previous))) return;
      drillRef.current = null;
      teamsRef.current = freshTeams();
      officerRef.current = freshOfficer();
      settledRef.current.clear();
      boardSeq.current++;
      setDrill(null);
      setTeams(teamsRef.current);
      setOfficer(officerRef.current);
      setCompletedBy({});
      const result = await callDrill<StartResponse>("start", {});
      absorb(result.offset);
      if (!result.ok) {
        setStartFailure(result.failure);
        return;
      }
      const { eventId, endsAt, panels } = result.data;
      const signedIn = await Promise.all(roles.map((role) => signInPanel(role, eventId, panels[role])));
      const sessions: Drill["sessions"] = {};
      signedIn.forEach((outcome, index) => {
        if (outcome.ok) sessions[roles[index]] = outcome.value;
      });
      const firstFailure = signedIn.find((outcome) => !outcome.ok);
      if (firstFailure && !firstFailure.ok) {
        setStartFailure(firstFailure.failure);
        const officer = signedIn[0];
        if (officer.ok) {
          const token = await panelToken(officer.value);
          if (token) {
            const ended = await callDrill("end", { eventId }, token);
            absorb(ended.offset);
          }
        }
        return;
      }
      const next = { eventId, endsAt, sessions };
      drillRef.current = next;
      setNow(Date.now());
      setDrill(next);
      await refreshBoard();
    } finally {
      startingRef.current = false;
      setStarting(false);
    }
  }

  useEffect(() => {
    if (!drill) return;
    const timer = window.setInterval(() => setNow(Date.now()), 250);
    return () => window.clearInterval(timer);
  }, [drill]);

  const onExpired = useEffectEvent((role: TeamRole, lease: Lease) => void settle(role, lease));
  useEffect(() => {
    for (const role of teamRoles) {
      const { phase } = teams[role];
      if (phase.kind !== "leased" || phase.lease.expiresAt > serverNow) continue;
      const key = `${role}:${phase.lease.taskId}:${phase.lease.leaseId}`;
      if (settledRef.current.has(key)) continue;
      settledRef.current.add(key);
      onExpired(role, phase.lease);
    }
  }, [teams, serverNow]);

  const onBoardDue = useEffectEvent(() => void refreshBoard());
  useEffect(() => {
    const time = Date.now() + offsetRef.current;
    const due = (officer.rows ?? []).flatMap((row) => row.state === "leased" && row.expiresAt > time ? [row.expiresAt] : []);
    if (!due.length) return;
    const timer = window.setTimeout(onBoardDue, Math.min(...due) - time + 1_200);
    return () => window.clearTimeout(timer);
  }, [officer.rows]);

  // Leaving the tab or losing the network hides addresses first; coming back re-asks the database before showing them.
  const onLeave = useEffectEvent((busy: BusyKey) => {
    for (const role of teamRoles) {
      updateTeam(role, (team) => team.phase.kind === "leased" ? { ...team, busy, phase: { ...team.phase, contact: null } } : team);
    }
  });
  const onReturn = useEffectEvent(() => {
    if (!drillRef.current) return;
    for (const role of teamRoles) void recheck(role);
    void refreshBoard();
  });
  useEffect(() => {
    const visibility = () => document.visibilityState === "hidden" ? onLeave("hiddenTab") : onReturn();
    const offline = () => onLeave("offline");
    const online = () => onReturn();
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("offline", offline);
    window.addEventListener("online", online);
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", online);
    };
  }, []);

  if (view === "intro") {
    return (
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 px-4 py-10 sm:px-6 sm:py-14">
        {hero}
        <div className="flex flex-col items-start gap-3">
          <button type="button" onClick={() => void start()} disabled={starting}
            className="min-h-12 rounded-full bg-stone-900 px-8 text-lg font-semibold text-white shadow-sm transition hover:bg-stone-700 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-amber-500 disabled:opacity-60">
            {t.intro.start}
          </button>
          <p className="text-sm text-stone-600">{t.intro.startHint}</p>
        </div>
        {details}
      </div>
    );
  }

  const over = drill !== null && drill.endsAt <= serverNow;
  const step = nextStep(
    { phase: teams.team_a.phase, leased: teams.team_a.leased, completed: teams.team_a.completed },
    { phase: teams.team_b.phase, leased: teams.team_b.leased, completed: teams.team_b.completed },
    serverNow,
  );
  const labels = Object.fromEntries(teamRoles.flatMap((role) => {
    const id = drill?.sessions[role]?.accountId;
    return id ? [[id, role]] : [];
  })) as Record<string, TeamRole>;

  return (
    <div className="mx-auto flex w-full max-w-7xl flex-col gap-4 px-3 py-4 sm:px-6 sm:py-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-stone-900 sm:text-2xl">{t.drill.title}</h1>
          <p className="text-sm text-stone-600" data-testid="drill-remaining">
            {drill ? (over ? t.drill.ended : t.drill.remaining(clockText(drill.endsAt - serverNow)))
              : starting ? t.drill.settingUp : t.drill.notStarted}
          </p>
        </div>
        <button type="button" onClick={() => void start()} disabled={starting}
          className="min-h-11 rounded-full border border-stone-300 bg-white px-5 text-sm font-semibold text-stone-800 transition hover:border-stone-500 focus-visible:outline-3 focus-visible:outline-offset-2 focus-visible:outline-amber-500 disabled:opacity-60">
          {starting ? t.drill.starting : t.drill.restart}
        </button>
      </div>
      {startFailure && <ErrorNotice failure={startFailure} title={t.drill.startFailed} />}
      {over && <p role="status" className="rounded-xl border border-stone-300 bg-stone-100 p-4 text-stone-800">{t.drill.overNotice}</p>}
      {drill && !over && <GuideBar step={step} />}
      {(drill || starting) && <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-[1fr_1fr_1.35fr]">
        {teamRoles.map((role) => (
          <TeamPanel key={`${role}-${teams[role].phase.kind === "leased"
            ? `${teams[role].phase.lease.taskId}:${teams[role].phase.lease.leaseId}` : teams[role].phase.kind}`} role={role} team={teams[role]}
            ready={Boolean(drill?.sessions[role]) && !starting}
            highlighted={step.target === role && !over} now={serverNow} over={over}
            onClaim={() => void locked(role, () => claimNext(role))}
            onComplete={(report) => locked(role, () => complete(role, report))} />
        ))}
        <div className="md:col-span-2 lg:col-span-1">
          <OfficerPanel state={officer} ready={Boolean(drill?.sessions.officer) && officer.loaded && !starting}
            now={serverNow} over={over} teamOf={labels} completedBy={completedBy}
            onRefresh={() => void refreshBoard()}
            onReturn={(taskId) => void locked("officer", () => officerAct("returning", "return", { taskId }))}
            onAdopt={(householdId, sourceId) => void locked("officer", () => officerAct("adopting", "adopt", { householdId, sourceId }))} />
        </div>
      </div>}
    </div>
  );
}
