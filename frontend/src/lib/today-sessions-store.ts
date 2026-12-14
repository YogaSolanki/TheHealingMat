"use client";

import { useEffect, useSyncExternalStore } from "react";
import {
  getTodaySessions,
  type TodaySessionSlot,
  type TodaySessionsAudience,
} from "@/lib/api";
import { getStoredToken } from "@/lib/auth-storage";
import {
  parseSlotLabel,
  splitSessionLabels,
} from "@/lib/member-session-schedule";

const STORAGE_KEY = "thm_today_sessions_v8";
const SESSION_TIMEZONE = "Asia/Kolkata";

export type TodaySessionsSnapshot = {
  labels: string[];
  morning: string[];
  special: string[];
  evening: string[];
  specialLabels: string[];
  audience: TodaySessionsAudience | null;
  date: string | null;
  dayLabel: string | null;
  todayTopic: string | null;
  tomorrowTopic: string | null;
  ready: boolean;
  refreshing: boolean;
};

type CachePayload = {
  date: string;
  audience: TodaySessionsAudience;
  dayLabel: string | null;
  labels: string[];
  specialLabels: string[];
  todayTopic: string | null;
  tomorrowTopic: string | null;
};

const EMPTY: TodaySessionsSnapshot = {
  labels: [],
  morning: [],
  special: [],
  evening: [],
  specialLabels: [],
  audience: null,
  date: null,
  dayLabel: null,
  todayTopic: null,
  tomorrowTopic: null,
  ready: false,
  refreshing: false,
};

/** Match backend Class Management day (Asia/Kolkata). */
export function todayIsoLocal(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: SESSION_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

function fromLabels(
  labels: string[],
  date: string | null,
  dayLabel: string | null,
  todayTopic: string | null,
  tomorrowTopic: string | null,
  specialLabels: string[] = [],
  audience: TodaySessionsAudience | null = null,
): Omit<TodaySessionsSnapshot, "ready" | "refreshing"> {
  const split = splitSessionLabels(labels, { specialLabels });
  return {
    labels,
    morning: split.morning,
    special: split.special,
    evening: split.evening,
    specialLabels,
    audience,
    date,
    dayLabel,
    todayTopic,
    tomorrowTopic,
  };
}

function uniqueSortedLabels(labels: string[]) {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of labels) {
    const label = raw.trim().replace(/\s+/g, " ");
    if (!label) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(label);
  }
  return unique.sort(
    (a, b) => (parseSlotLabel(a) ?? 0) - (parseSlotLabel(b) ?? 0),
  );
}

/** Defense-in-depth: never mix trial and membership slots on the client. */
function filterSessionsForAudience(
  sessions: TodaySessionSlot[],
  audience: TodaySessionsAudience,
) {
  return sessions.filter((row) => {
    const isTrial = Boolean(row.isTrial);
    const isSundayQa = Boolean(row.isSundayQa);
    if (audience === "trial") return isTrial && !isSundayQa;
    return !isTrial;
  });
}

function readCache(audience: TodaySessionsAudience): CachePayload | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachePayload;
    if (!parsed?.date || !Array.isArray(parsed.labels)) return null;
    if (parsed.date !== todayIsoLocal()) {
      window.sessionStorage.removeItem(STORAGE_KEY);
      return null;
    }
    if (parsed.audience !== audience) {
      // Wrong audience (trial vs membership) — do not reuse.
      return null;
    }
    return {
      date: parsed.date,
      audience: parsed.audience,
      dayLabel: parsed.dayLabel ?? null,
      labels: parsed.labels.filter(
        (item) => typeof item === "string" && item.trim(),
      ),
      specialLabels: Array.isArray(parsed.specialLabels)
        ? parsed.specialLabels.filter(
            (item) => typeof item === "string" && item.trim(),
          )
        : [],
      todayTopic:
        typeof parsed.todayTopic === "string" ? parsed.todayTopic : null,
      tomorrowTopic:
        typeof parsed.tomorrowTopic === "string" ? parsed.tomorrowTopic : null,
    };
  } catch {
    return null;
  }
}

function writeCache(payload: CachePayload) {
  if (typeof window === "undefined") return;
  window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
}

/** Milliseconds until the next Asia/Kolkata midnight (+ tiny buffer). */
function msUntilNextIstMidnight(now = new Date()) {
  const today = todayIsoLocal(now);
  const next = new Date(`${today}T00:00:00+05:30`);
  next.setTime(next.getTime() + 24 * 60 * 60 * 1000 + 250);
  return Math.max(1000, next.getTime() - now.getTime());
}

class TodaySessionsStore {
  private labels: string[] = [];
  private specialLabels: string[] = [];
  private audience: TodaySessionsAudience | null = null;
  private date: string | null = null;
  private dayLabel: string | null = null;
  private todayTopic: string | null = null;
  private tomorrowTopic: string | null = null;
  private ready = false;
  private refreshing = false;
  private inflight: Promise<string[]> | null = null;
  private inflightAudience: TodaySessionsAudience | null = null;
  private listeners = new Set<() => void>();
  private cachedSnapshot: TodaySessionsSnapshot = EMPTY;

  constructor() {
    // Do not hydrate from cache until audience is known (set via ensure).
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.cachedSnapshot;

  getServerSnapshot = () => EMPTY;

  private rebuildSnapshot() {
    this.cachedSnapshot = {
      ...fromLabels(
        this.labels,
        this.date,
        this.dayLabel,
        this.todayTopic,
        this.tomorrowTopic,
        this.specialLabels,
        this.audience,
      ),
      ready: this.ready,
      refreshing: this.refreshing,
    };
  }

  private emit() {
    this.rebuildSnapshot();
    for (const listener of this.listeners) listener();
  }

  /** True when stored schedule is for a different calendar day than now. */
  isStaleForToday() {
    const today = todayIsoLocal();
    return !this.date || this.date !== today;
  }

  /**
   * If the calendar day rolled over (or cache is for another day),
   * force-fetch today's Class Management slots.
   */
  ensureCurrentDay(audience: TodaySessionsAudience) {
    if (
      !this.isStaleForToday() &&
      this.ready &&
      this.audience === audience
    ) {
      return Promise.resolve(this.labels);
    }
    return this.ensure({ force: true, audience });
  }

  /** Load once from cache/memory; network only on miss or force refresh. */
  async ensure(options: {
    audience: TodaySessionsAudience;
    force?: boolean;
    /** Fetch without flipping `refreshing` (no skeleton UI). */
    silent?: boolean;
  }): Promise<string[]> {
    const audience = options.audience;
    const force = options.force === true;
    const silent = options.silent === true;
    const today = todayIsoLocal();

    if (!force) {
      const topicsReady =
        this.todayTopic !== null && this.tomorrowTopic !== null;
      if (
        this.ready &&
        this.date === today &&
        this.audience === audience &&
        topicsReady
      ) {
        return this.labels;
      }
      const cached = readCache(audience);
      if (
        cached &&
        cached.date === today &&
        cached.todayTopic !== null &&
        cached.tomorrowTopic !== null
      ) {
        this.labels = uniqueSortedLabels(cached.labels);
        this.specialLabels = uniqueSortedLabels(cached.specialLabels);
        this.audience = cached.audience;
        this.date = cached.date;
        this.dayLabel = cached.dayLabel;
        this.todayTopic = cached.todayTopic;
        this.tomorrowTopic = cached.tomorrowTopic;
        this.ready = true;
        this.emit();
        return this.labels;
      }
    }

    if (this.inflight && this.inflightAudience === audience) {
      return this.inflight;
    }

    const token = getStoredToken();
    if (!token) {
      this.labels = [];
      this.specialLabels = [];
      this.audience = audience;
      this.date = today;
      this.dayLabel = null;
      this.todayTopic = null;
      this.tomorrowTopic = null;
      this.ready = true;
      this.refreshing = false;
      this.emit();
      return this.labels;
    }

    if (!silent) {
      this.refreshing = true;
      this.emit();
    }

    this.inflightAudience = audience;
    this.inflight = getTodaySessions(token)
      .then((data) => {
        const responseAudience =
          data.audience === "trial" || data.audience === "member"
            ? data.audience
            : audience;
        // If the server audience differs from what this caller asked for,
        // still honor the server (source of truth) but store under that audience.
        const effectiveAudience = responseAudience;
        const sessions = filterSessionsForAudience(
          data.sessions ?? [],
          effectiveAudience,
        );
        const labels = uniqueSortedLabels(
          sessions
            .map((row) => row.sessionTimeLabel?.trim())
            .filter((label): label is string => Boolean(label)),
        );
        const specialLabels = uniqueSortedLabels(
          sessions
            .filter(
              (row) => Boolean(row.isSpecial) || Boolean(row.isSundayQa),
            )
            .map((row) => row.sessionTimeLabel?.trim())
            .filter((label): label is string => Boolean(label)),
        );
        this.labels = labels;
        this.specialLabels = specialLabels;
        this.audience = effectiveAudience;
        this.date = data.date ?? today;
        this.dayLabel = data.dayLabel ?? null;
        this.todayTopic =
          typeof data.todayTopic === "string" ? data.todayTopic.trim() : "";
        this.tomorrowTopic =
          typeof data.tomorrowTopic === "string"
            ? data.tomorrowTopic.trim()
            : "";
        this.ready = true;
        writeCache({
          date: this.date,
          audience: effectiveAudience,
          dayLabel: this.dayLabel,
          labels: this.labels,
          specialLabels: this.specialLabels,
          todayTopic: this.todayTopic,
          tomorrowTopic: this.tomorrowTopic,
        });
        this.emit();
        return this.labels;
      })
      .catch(() => {
        if (
          !this.ready ||
          this.isStaleForToday() ||
          this.audience !== audience
        ) {
          this.labels = [];
          this.specialLabels = [];
          this.audience = audience;
          this.date = today;
          this.dayLabel = null;
          this.todayTopic = null;
          this.tomorrowTopic = null;
          this.ready = true;
        }
        this.emit();
        return this.labels;
      })
      .finally(() => {
        if (!silent) this.refreshing = false;
        this.inflight = null;
        this.inflightAudience = null;
        this.emit();
      });

    return this.inflight;
  }

  refresh(audience: TodaySessionsAudience) {
    return this.ensure({ force: true, audience });
  }

  /** Force-fetch today's slots without showing the skeleton loader. */
  refreshSilent(audience: TodaySessionsAudience) {
    return this.ensure({ force: true, silent: true, audience });
  }
}

export const todaySessionsStore = new TodaySessionsStore();

export function useTodaySessions(
  enabled = true,
  audience: TodaySessionsAudience | null = null,
): TodaySessionsSnapshot & {
  refresh: () => Promise<string[]>;
  refreshSilent: () => Promise<string[]>;
} {
  const snapshot = useSyncExternalStore(
    todaySessionsStore.subscribe,
    todaySessionsStore.getSnapshot,
    todaySessionsStore.getServerSnapshot,
  );

  useEffect(() => {
    if (!enabled || !audience) return;

    void todaySessionsStore.ensure({ audience });

    function syncDay() {
      if (!audience) return;
      void todaySessionsStore.ensureCurrentDay(audience);
    }

    function onVisibility() {
      if (document.visibilityState === "visible") syncDay();
    }

    window.addEventListener("focus", syncDay);
    document.addEventListener("visibilitychange", onVisibility);

    let midnightTimer = window.setTimeout(function scheduleNext() {
      syncDay();
      midnightTimer = window.setTimeout(scheduleNext, msUntilNextIstMidnight());
    }, msUntilNextIstMidnight());

    const pollTimer = window.setInterval(syncDay, 60_000);

    return () => {
      window.removeEventListener("focus", syncDay);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearTimeout(midnightTimer);
      window.clearInterval(pollTimer);
    };
  }, [enabled, audience]);

  return {
    ...snapshot,
    refresh: () =>
      audience
        ? todaySessionsStore.refresh(audience)
        : Promise.resolve(snapshot.labels),
    refreshSilent: () =>
      audience
        ? todaySessionsStore.refreshSilent(audience)
        : Promise.resolve(snapshot.labels),
  };
}
