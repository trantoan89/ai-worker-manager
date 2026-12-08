/**
 * Goals (`awm goal`, DESIGN.md §18): Claude Code's /goal, sent to a worker's
 * session as a bare command. While a goal is set, a separate evaluator checks
 * the condition each time the worker stops, and sends it back to work if the
 * condition does not hold yet, all within one turn (one init, one result).
 *
 * The SDK stream does not report the goal's state (no `active_goal` messages in
 * 0.3.337, probe t10); the transcript does, as `goal_status` attachments:
 *   set:    met=false, sentinel=true
 *   check:  met=true|false, reason (iterations and durationMs once met)
 *   clear:  met=true,  sentinel=true
 */
import { lastRecord } from "./adopt.ts";

/** The goal the manager tracks for a worker (workers.goal, as JSON). */
export interface WorkerGoal {
  condition: string;
  /** Who set it and gets the reports: "human" or a worker. */
  from: string;
  /** The goal message, which the reports answer; null when the goal was found in the transcript (set while attached). */
  msgId: string | null;
  setAt: number;
  /** The evaluator's last reason it is not met yet. */
  reason?: string;
  /** When a turn last ended with the goal still unmet (the worker stopped; any message continues it). */
  stoppedAt?: number;
}

/** One goal_status record of a transcript. */
export interface GoalRecord {
  time: number;
  condition: string;
  met: boolean;
  /** A set (met=false) or a clear (met=true) rather than an evaluator check. */
  sentinel: boolean;
  reason?: string;
  iterations?: number;
}

/** What the last record says about the session's goal. */
export type GoalState = "active" | "met" | "cleared";

export function goalState(r: GoalRecord): GoalState {
  if (!r.met) return "active";
  return r.sentinel ? "cleared" : "met";
}

/** How far back a transcript is searched for its last goal_status record. */
const GOAL_TAIL_MAX = 8 << 20;

/** The last goal_status record of a transcript, or null if none is in its last 8 MB. */
export function lastGoalRecord(file: string): GoalRecord | null {
  return lastRecord(
    file,
    '"goal_status"',
    (rec) => {
      const a = rec.attachment as Record<string, unknown> | undefined;
      if (rec.type !== "attachment" || a?.type !== "goal_status" || typeof a.condition !== "string") return undefined;
      return {
        time: Date.parse(String(rec.timestamp)) || 0,
        condition: a.condition,
        met: a.met === true,
        sentinel: a.sentinel === true,
        ...(typeof a.reason === "string" ? { reason: a.reason } : {}),
        ...(typeof a.iterations === "number" ? { iterations: a.iterations } : {}),
      };
    },
    GOAL_TAIL_MAX,
  );
}

export function parseGoal(s: string | null | undefined): WorkerGoal | null {
  if (!s) return null;
  try {
    return JSON.parse(s) as WorkerGoal;
  } catch {
    return null;
  }
}

/** The body of a goal message that clears the goal instead of setting one. */
export const CLEAR_GOAL = "clear";

export const isClear = (body: string) => body.trim().toLowerCase() === CLEAR_GOAL;

/** The condition as /goal gets it: on one line, as it would be typed. */
export const goalCondition = (body: string) => body.replace(/\s+/g, " ").trim();

/** What a goal message sends to the session: a bare slash command, so Claude Code runs it. */
export function goalCommand(body: string): string {
  return isClear(body) ? "/goal clear" : `/goal ${goalCondition(body)}`;
}
