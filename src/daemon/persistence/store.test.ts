import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { afterEach, describe, test } from "node:test"
import {
  PREMIND_CLIENT_LEASE_TTL_MS,
  PREMIND_CLOSED_SESSION_RETENTION_MS,
  PREMIND_IDLE_SESSION_RETENTION_MS,
  PREMIND_PR_STREAM_RETENTION_MS,
  PREMIND_REMINDER_HANDOFF_STALE_MS,
  PREMIND_SETTLED_HANDOFF_RETENTION_MS,
} from "../../shared/constants.ts"
import { StateStore } from "./store.ts"
import type { PullRequestSnapshot } from "../github/types.ts"
import { diffSnapshot } from "../github/diff.ts"

const tempPaths: string[] = []

const createStore = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
  const dbPath = path.join(dir, "premind.db")
  tempPaths.push(dir)
  return new StateStore(dbPath)
}

const confirmReminder = (store: StateStore, batchId: string, sessionId: string) => {
  assert.equal(store.ackReminder({ batchId, sessionId, state: "handed_off" }), true)
  assert.equal(store.ackReminder({ batchId, sessionId, state: "confirmed" }), true)
}

const snapshot = (): PullRequestSnapshot => ({
  core: {
    number: 7,
    title: "Track PR",
    url: "https://github.com/acme/repo/pull/7",
    state: "OPEN",
    isDraft: false,
    headRefName: "feature/x",
    baseRefName: "main",
    headRefOid: "sha-7",
    mergeStateStatus: "CLEAN",
    reviewDecision: null,
    updatedAt: "2026-04-08T00:00:00Z",
  },
  reviews: [],
  issueComments: [],
  reviewComments: [],
  checks: [],
  fetchedAt: Date.now(),
})

afterEach(() => {
  while (tempPaths.length > 0) {
    const dir = tempPaths.pop()
    if (dir) fs.rmSync(dir, { recursive: true, force: true })
  }
})

describe("StateStore", () => {
  test("waits for a transient external database lock", { timeout: 5_000 }, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-lock-test-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)

    const initialStore = new StateStore(dbPath)
    initialStore.close()

    const lockHolder = spawn(
      process.execPath,
      [
        "-e",
        `
          const { DatabaseSync } = require("node:sqlite");
          const db = new DatabaseSync(process.argv[1]);
          db.exec("BEGIN EXCLUSIVE");
          process.stdout.write("locked\\n");
          setTimeout(() => { db.exec("COMMIT"); db.close(); }, 100);
        `,
        dbPath,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    )
    await once(lockHolder.stdout!, "data")

    const startedAt = Date.now()
    const store = new StateStore(dbPath)
    const elapsedMs = Date.now() - startedAt
    try {
      assert.ok(elapsedMs >= 75, `expected the store to wait for the lock, waited ${elapsedMs}ms`)
    } finally {
      store.close()
    }
    const [exitCode] = await once(lockHolder, "exit")
    assert.equal(exitCode, 0)
  })

  for (const scenario of [
    { name: "initial failing check", failing: true, conflict: false, manual: false, stale: false },
    { name: "initial conflict", failing: false, conflict: true, manual: false, stale: false },
    { name: "clean initial snapshot", failing: false, conflict: false, manual: false, stale: false },
    { name: "manual initial failing check", failing: true, conflict: false, manual: true, stale: false },
    { name: "manual initial conflict", failing: false, conflict: true, manual: true, stale: false },
    { name: "stale-head initial failing check", failing: true, conflict: false, manual: false, stale: true },
    { name: "stale-head initial conflict", failing: false, conflict: true, manual: false, stale: true },
  ]) {
    test(`renders ${scenario.name} from persisted snapshot diff`, () => {
      const store = createStore()
      try {
        store.registerClient("client-1", { pid: 123, projectRoot: "/tmp/project" })
        store.registerSession({
          clientId: "client-1", sessionId: "session-1", repo: "acme/repo",
          branch: "feature/x", isPrimary: true, status: "active", busyState: "idle",
        })
        if (scenario.manual) {
          store.upsertSubscription({
            sessionId: "session-1", repo: "acme/repo", prNumber: 7, source: "manual",
          })
        } else {
          store.recordBranchAssociation("acme/repo", "feature/x", 7)
        }
        const initial = snapshot()
        initial.core.mergeStateStatus = scenario.conflict ? "DIRTY" : "CLEAN"
        initial.checks = scenario.failing ? [{ name: "lint", state: "FAILURE" }] : []
        const events = diffSnapshot(null, initial)
        assert.deepEqual(events.map((event) => event.kind), ["pr.snapshot.initialized"])
        store.saveSnapshotAndEvents("acme/repo", 7, initial, events)
        if (scenario.stale) {
          const current = snapshot()
          current.core.headRefOid = "sha-new"
          store.saveSnapshot("acme/repo", 7, current)
        }

        const batch = store.buildReminderBatch("session-1")
        assert.ok(batch)
        assert.equal(batch.events.length, 1)
        assert.equal(batch.events[0]!.kind, "pr.snapshot.initialized")
        const expected = scenario.stale ? diffSnapshot(null, store.getSnapshot("acme/repo", 7)!)[0]! : events[0]!
        assert.equal(batch.events[0]!.summary, expected.summary)
        assert.equal(batch.events[0]!.priority, expected.priority)
        assert.equal("headSha" in batch.events[0]!, false)
        assert.equal("hasMergeConflict" in batch.events[0]!, false)
        assert.equal("failingChecks" in batch.events[0]!, false)
        if (scenario.stale || (!scenario.failing && !scenario.conflict)) {
          assert.doesNotMatch(batch.reminderText, /Action required:/)
        } else if (scenario.manual) {
          assert.match(batch.reminderText, /This PR is observation-only/)
          assert.match(batch.reminderText, /Observation-only CI\/conflict update/)
          assert.doesNotMatch(batch.reminderText, /wait for authorization/)
        } else {
          assert.match(batch.reminderText, /target worktree is not active/)
          assert.match(batch.reminderText, /do not make changes until you activate the matching worktree/)
        }
      } finally {
        store.close()
      }
    })
  }

  test("advances delivery cursor after confirmed ack", () => {
    const store = createStore()

    store.registerClient("client-1", { pid: 123, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-1",
      sessionId: "session-1",
      repo: "acme/repo",
      branch: "feature/x",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/x", 7)
    store.saveSnapshot("acme/repo", 7, { ...snapshot(), checks: [{ name: "lint", state: "FAILURE" }] })
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "issue_comment.created:11",
        kind: "issue_comment.created",
        priority: "high",
        summary: "New issue comment from bob",
        payload: { commentId: 11 },
      },
      {
        dedupeKey: "check.failed:lint:sha-7",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: lint",
        payload: { name: "lint", headSha: "sha-7" },
      },
    ])

    const batch = store.buildReminderBatch("session-1")
    assert.ok(batch)
    assert.equal(batch.events.length, 2)
    assert.match(
      batch.reminderText,
      /target worktree is not active/,
    )

    const pending = store.getPendingReminder("session-1")
    assert.equal(pending?.batchId, batch.batchId)

    confirmReminder(store, batch!.batchId, "session-1")

    assert.equal(store.getPendingReminder("session-1"), null)
    assert.equal(store.buildReminderBatch("session-1"), null)

    store.close()
  })

  test("supersedes check.failed/check.cancelled events from a replaced commit into one low-priority summary", () => {
    const store = createStore()

    store.registerClient("client-1", { pid: 123, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-1",
      sessionId: "session-1",
      repo: "acme/repo",
      branch: "feature/x",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/x", 7)
    // The PR has already moved on to sha-new; these events were recorded
    // while sha-old was still HEAD (e.g. before the agent pushed a fix).
    store.saveSnapshot("acme/repo", 7, { ...snapshot(), core: { ...snapshot().core, headRefOid: "sha-new" } })
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "check.failed:lint:sha-old",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: lint",
        payload: { name: "lint", headSha: "sha-old" },
      },
      {
        dedupeKey: "check.cancelled:build:sha-old",
        kind: "check.cancelled",
        priority: "low",
        summary: "Check cancelled: build",
        payload: { name: "build", headSha: "sha-old" },
      },
    ])

    const batch = store.buildReminderBatch("session-1")
    assert.ok(batch)
    assert.equal(batch.events.length, 1)
    assert.equal(batch.events[0]!.kind, "check.superseded")
    assert.match(batch.events[0]!.summary, /1 failed, 1 cancelled on sha-old \(superseded by sha-new\)/)
    assert.doesNotMatch(batch.reminderText, /Changes:/)
    assert.match(batch.reminderText, /Superseded:/)
    assert.doesNotMatch(batch.reminderText, /Action required/)

    store.close()
  })

  test("keeps a live check.failed on HEAD actionable while a superseded one from the prior commit is summarized", () => {
    const store = createStore()

    store.registerClient("client-1", { pid: 123, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-1",
      sessionId: "session-1",
      repo: "acme/repo",
      branch: "feature/x",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/x", 7)
    store.saveSnapshot("acme/repo", 7, { ...snapshot(), core: { ...snapshot().core, headRefOid: "sha-new" } })
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "check.failed:lint:sha-old",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: lint",
        payload: { name: "lint", headSha: "sha-old" },
      },
      {
        dedupeKey: "check.failed:build:sha-new",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: build",
        payload: { name: "build", headSha: "sha-new" },
      },
    ])
    store.saveSnapshot("acme/repo", 7, { ...snapshot(), core: { ...snapshot().core, headRefOid: "sha-new" },
      checks: [{ name: "build", state: "FAILURE" }] })

    const batch = store.buildReminderBatch("session-1")
    assert.ok(batch)
    assert.equal(batch.events.length, 2)
    assert.ok(batch.events.some((event) => event.kind === "check.failed" && event.summary.includes("build")))
    assert.ok(batch.events.some((event) => event.kind === "check.superseded" && event.summary.includes("lint") === false))
    assert.match(batch.reminderText, /Changes:\n1\. check\.failed - Check failed: build/)
    assert.match(batch.reminderText, /Superseded:\n1\. check\.superseded - 1 failed on sha-old \(superseded by sha-new\)/)
    assert.match(batch.reminderText, /target worktree is not active/)

    store.close()
  })

  test("retains check.failed history with no recorded headSha as unverified", () => {
    const store = createStore()

    store.registerClient("client-1", { pid: 123, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-1",
      sessionId: "session-1",
      repo: "acme/repo",
      branch: "feature/x",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/x", 7)
    store.saveSnapshot("acme/repo", 7, { ...snapshot(), core: { ...snapshot().core, headRefOid: "sha-new" } })
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "check.failed:lint:unknown",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: lint",
        payload: { name: "lint" },
      },
    ])

    const batch = store.buildReminderBatch("session-1")
    assert.ok(batch)
    assert.equal(batch.events.length, 1)
    assert.equal(batch.events[0]!.kind, "check.unverified")
    assert.match(batch.reminderText, /UNVERIFIED history: Check failed: lint/)
    assert.match(batch.reminderText, /Verify current status before acting/)
    assert.doesNotMatch(batch.reminderText, /Action required/)

    store.close()
  })


  test("persists a snapshot and its events atomically", () => {
    const store = createStore()
    const mergedSnapshot = { ...snapshot(), core: { ...snapshot().core, state: "MERGED" } }
    const events = [
      {
        dedupeKey: "pr.merged:https://github.com/acme/repo/pull/7",
        kind: "pr.merged",
        priority: "high" as const,
        summary: "Branch feature/x was merged",
        referenceLink: mergedSnapshot.core.url,
        payload: { prNumber: 7, state: "MERGED" },
      },
    ]

    store.saveSnapshotAndEvents("acme/repo", 7, mergedSnapshot, events, 123)

    assert.equal(store.getSnapshot("acme/repo", 7)?.core.state, "MERGED")
    const eventCount = (store as any).db
      .prepare("SELECT COUNT(*) AS count FROM pr_events WHERE repo = ? AND pr_number = ?")
      .get("acme/repo", 7) as { count: number }
    assert.equal(eventCount.count, 1)

    store.close()
  })

  test("rolls back the snapshot when event persistence fails", () => {
    const store = createStore()
    const mergedSnapshot = { ...snapshot(), core: { ...snapshot().core, state: "MERGED" } }
    const invalidEvents = [
      {
        dedupeKey: "pr.merged:https://github.com/acme/repo/pull/7",
        kind: "pr.merged",
        priority: "high" as const,
        summary: "Branch feature/x was merged",
        payload: { prNumber: 7, state: "MERGED" },
      },
      {
        dedupeKey: "invalid-event",
        kind: "pr.merged",
        priority: "high" as const,
        summary: "Invalid event payload",
        payload: { invalid: BigInt(1) },
      },
    ]

    assert.throws(() => store.saveSnapshotAndEvents("acme/repo", 7, mergedSnapshot, invalidEvents, 123))
    assert.equal(store.getSnapshot("acme/repo", 7), null)
    const eventCount = (store as any).db
      .prepare("SELECT COUNT(*) AS count FROM pr_events WHERE repo = ? AND pr_number = ?")
      .get("acme/repo", 7) as { count: number }
    assert.equal(eventCount.count, 0)

    store.close()
  })
  test("keeps failed reminder batches retryable", () => {
    const store = createStore()

    store.registerClient("client-2", { pid: 456, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-2",
      sessionId: "session-2",
      repo: "acme/repo",
      branch: "feature/y",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/y", 8)
    store.insertEvents("acme/repo", 8, [
      {
        dedupeKey: "review.approved:9",
        kind: "review.approved",
        priority: "high",
        summary: "alice approved",
        payload: { reviewId: 9 },
      },
    ])

    const batch = store.buildReminderBatch("session-2")
    assert.ok(batch)
    assert.doesNotMatch(batch.reminderText, /Action required:/)

    store.ackReminder({
      batchId: batch!.batchId,
      sessionId: "session-2",
      state: "failed",
      error: "network",
    })

    const retryBatch = store.getPendingReminder("session-2")
    assert.equal(retryBatch?.batchId, batch.batchId)

    store.close()
  })

  test("keeps every in-flight bundle member until acknowledgement", () => {
    const store = createStore()
    store.registerClient("bundle-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "bundle-client",
      sessionId: "bundle-session",
      repo: "acme/repo",
      branch: "feature/bundle",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    const subscriptions = [
      { prNumber: 7, source: "manual" as const },
      { prNumber: 8, source: "manual" as const },
      { prNumber: 9, source: "automatic" as const },
    ].map(({ prNumber, source }) =>
      store.upsertSubscription({
        sessionId: "bundle-session",
        repo: "acme/repo",
        prNumber,
        source,
      }),
    )
    const batchIds = subscriptions.map((subscription) =>
      store.createOrReplaceReminder(
        "bundle-session",
        subscription.subscriptionId,
        `Reminder ${subscription.prNumber}`,
        [],
        0,
      ),
    )
    const bundle = store.claimReminderBundle("bundle-session")
    assert.ok(bundle)

    assert.equal(store.unsubscribe("bundle-session", "acme/repo", 8), true)
    assert.equal(store.deactivateAutomaticSubscriptions("bundle-session"), 1)
    assert.equal(
      store.ackReminderBundle({
        sessionId: "bundle-session",
        handoffId: bundle.handoffId,
        state: "confirmed",
      }),
      3,
    )
    assert.deepEqual(
      batchIds.map((batchId) => store.getReminderBatchRecord(batchId)),
      [null, null, null],
    )
    store.close()
  })

  test("prunes settled handoff records after retention but keeps unsettled claims", () => {
    const store = createStore()
    store.registerClient("bundle-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "bundle-client",
      sessionId: "bundle-session",
      repo: "acme/repo",
      branch: "feature/bundle",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    const subscription = store.upsertSubscription({
      sessionId: "bundle-session",
      repo: "acme/repo",
      prNumber: 7,
      source: "manual",
    })
    store.createOrReplaceReminder("bundle-session", subscription.subscriptionId, "First", [], 0)
    const settled = store.claimReminderBundle("bundle-session")
    assert.ok(settled)
    const settledAt = Date.now()
    const ack = { sessionId: "bundle-session", handoffId: settled.handoffId, state: "confirmed" as const }
    assert.equal(store.ackReminderBundle(ack, settledAt), 1)
    store.createOrReplaceReminder("bundle-session", subscription.subscriptionId, "Second", [], 0)
    const unsettled = store.claimReminderBundle("bundle-session", settledAt)
    assert.ok(unsettled)

    const cutoff = settledAt + PREMIND_SETTLED_HANDOFF_RETENTION_MS
    assert.equal(store.pruneSettledHandoffs(cutoff - 1), 0)
    assert.equal(store.ackReminderBundle(ack), 1, "a retried ack stays idempotent within retention")
    // The settlement and its execution claim.
    assert.equal(store.pruneSettledHandoffs(cutoff), 2)
    assert.equal(store.ackReminderBundle(ack), 0)
    assert.equal(
      store.validateHandoffExecution({
        handoffId: unsettled.handoffId,
        sessionId: "bundle-session",
        ownerInstanceId: "legacy-singleton",
        sessionGeneration: 0,
        executionGeneration: unsettled.executionGeneration,
        expiresAt: settledAt,
      }, settledAt),
      true,
    )
    store.close()
  })

  for (const recovery of ["stale handoff", "daemon restart"] as const) {
    test(`keeps new events out of the retried bundle after ${recovery}`, () => {
      const store = createStore()
      const now = 10_000
      const session = {
        sessionId: "opencode-session",
        host: "opencode" as const,
        repo: "acme/repo",
        branch: "feature/bundle",
        isPrimary: true,
        busyState: "idle" as const,
      }
      const attach = (clientId: string, time: number) => {
        store.registerClient(clientId, { pid: 1, projectRoot: "/tmp/project" }, time)
        store.registerSession({ ...session, clientId, status: "active" }, time)
      }
      const addUpdate = (prNumber: number, number: number) => {
        store.insertEvents("acme/repo", prNumber, [{
          dedupeKey: `comment:${number}`, kind: "issue_comment.created",
          priority: "high", summary: `Comment ${number}`, payload: {},
        }])
      }
      attach("old-client", now)
      for (const prNumber of [7, 8]) {
        store.upsertSubscription({ sessionId: session.sessionId, repo: session.repo, prNumber, source: "manual" })
      }
      addUpdate(7, 1)
      const owner = { ownerInstanceId: "old-instance", sessionGeneration: 1 }
      const original = store.claimReminderBundle(session.sessionId, now, owner)
      assert.ok(original)
      let retryAt = now + PREMIND_REMINDER_HANDOFF_STALE_MS + 1
      let retryOwner = owner
      if (recovery === "daemon restart") {
        retryAt = now + 1
        store.recoverFromRestart(retryAt)
        attach("new-client", retryAt)
        retryOwner = { ownerInstanceId: "new-instance", sessionGeneration: 2 }
      }
      addUpdate(7, 2)
      addUpdate(8, 3)

      const retry = store.claimReminderBundle(session.sessionId, retryAt, retryOwner)
      assert.equal(retry?.handoffId, original.handoffId)
      assert.deepEqual(retry?.batches.map(({ batchId }) => batchId), original.batches.map(({ batchId }) => batchId))
      assert.equal(store.ackReminderBundle({
        sessionId: session.sessionId, handoffId: original.handoffId, state: "confirmed",
      }, retryAt), 1)
      const next = store.claimReminderBundle(session.sessionId, retryAt, retryOwner)
      assert.ok(next)
      assert.notEqual(next.handoffId, original.handoffId)
      assert.deepEqual(next.batches.map(({ prNumber }) => prNumber).sort(), [7, 8])
      store.close()
    })
  }

  test("failed bundle acknowledgement removes members canceled in flight", () => {
    const store = createStore()
    store.registerClient("bundle-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "bundle-client",
      sessionId: "bundle-session",
      repo: "acme/repo",
      branch: "feature/bundle",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    const subscriptions = [7, 8].map((prNumber) =>
      store.upsertSubscription({
        sessionId: "bundle-session",
        repo: "acme/repo",
        prNumber,
        source: "manual",
      }),
    )
    const batchIds = subscriptions.map((subscription) =>
      store.createOrReplaceReminder(
        "bundle-session",
        subscription.subscriptionId,
        `Reminder ${subscription.prNumber}`,
        [],
        0,
      ),
    )
    const bundle = store.claimReminderBundle("bundle-session")
    assert.ok(bundle)
    assert.equal(store.unsubscribe("bundle-session", "acme/repo", 8), true)

    assert.equal(
      store.ackReminderBundle({
        sessionId: "bundle-session",
        handoffId: bundle.handoffId,
        state: "failed",
        error: "host injection failed",
      }),
      2,
    )
    assert.equal(store.getReminderBatchRecord(batchIds[1]), null)
    assert.equal(store.getReminderBatchRecord(batchIds[0])?.state, "failed")

    const retry = store.claimReminderBundle("bundle-session")
    assert.ok(retry)
    assert.deepEqual(
      retry.batches.map(({ batchId }) => batchId),
      [batchIds[0]],
    )
    store.close()
  })

  test("paused sessions block delivery and resumed sessions recover", () => {
    const store = createStore()

    store.registerClient("client-3", { pid: 789, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-3",
      sessionId: "session-3",
      repo: "acme/repo",
      branch: "feature/z",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/z", 10)
    store.insertEvents("acme/repo", 10, [
      {
        dedupeKey: "check.failed:build:sha-10",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: build",
        payload: { name: "build" },
      },
    ])

    // Pause the session — should block delivery.
    store.setSessionPaused("session-3", true)
    assert.equal(store.buildReminderBatch("session-3"), null)

    // Events should still accumulate while paused.
    store.insertEvents("acme/repo", 10, [
      {
        dedupeKey: "issue_comment.created:99",
        kind: "issue_comment.created",
        priority: "high",
        summary: "New comment while paused",
        payload: { commentId: 99 },
      },
    ])
    assert.equal(store.buildReminderBatch("session-3"), null)

    // Resume — should now deliver both events.
    store.setSessionPaused("session-3", false)
    const batch = store.buildReminderBatch("session-3")
    assert.ok(batch)
    assert.equal(batch.events.length, 2)

    store.close()
  })

  test("paused sessions keep subscriptions watched but cannot claim pending reminders", () => {
    const store = createStore()
    store.registerClient("pause-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "pause-client",
      sessionId: "pause-session",
      repo: "acme/repo",
      branch: "feature/pause",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    const subscriptions = [
      { prNumber: 21, source: "automatic" as const },
      { prNumber: 22, source: "manual" as const },
    ].map(({ prNumber, source }) =>
      store.upsertSubscription({
        sessionId: "pause-session",
        repo: "acme/repo",
        prNumber,
        source,
      }),
    )
    // A batch built before pausing must stay pending, not be handed off.
    const prebuiltBatchId = store.createOrReplaceReminder(
      "pause-session",
      subscriptions[0].subscriptionId,
      "Reminder 21",
      [],
      0,
    )
    const subscriptionState = () =>
      store
        .listSessionSubscriptions("pause-session", "active")
        .map(({ subscriptionId, prNumber, source }) => ({ subscriptionId, prNumber, source }))
    const before = subscriptionState()

    assert.equal(store.setSessionPaused("pause-session", true), true)
    store.insertEvents("acme/repo", 22, [
      {
        dedupeKey: "issue_comment.created:22",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Comment while paused",
        payload: { commentId: 22 },
      },
    ])

    assert.deepEqual(subscriptionState(), before)
    assert.deepEqual(
      store.listPrWatchTargets().map(({ pr_number }) => pr_number).sort(),
      [21, 22],
    )
    assert.equal(store.claimReminderBundle("pause-session"), null)
    assert.equal(store.claimReminder("pause-session"), null)
    assert.equal(store.getReminderBatchRecord(prebuiltBatchId)?.state, "built")

    // Lifecycle transitions never lift a pause: Pi deletes and re-registers its
    // session on reload, Codex and Claude mark it dormant or closed, and the
    // reaper closes it after inactivity.
    const register = () =>
      store.registerSession({
        clientId: "pause-client",
        sessionId: "pause-session",
        repo: "acme/repo",
        branch: "feature/pause",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      })
    register()
    assert.equal(store.isSessionPaused("pause-session"), true)
    assert.equal(store.releaseSessionOwner("pause-session"), true)
    register()
    assert.equal(store.isSessionPaused("pause-session"), true)
    store.reapStaleSessions(0, Date.now() + 1)
    // Reaping detaches rather than closes, preserving durable session state.
    assert.equal(store.getSession("pause-session")?.status, "detached")
    register()
    assert.equal(store.isSessionPaused("pause-session"), true)
    assert.equal(store.claimReminderBundle("pause-session"), null)
    assert.equal(
      store.listSessionSummaries().find(({ sessionId }) => sessionId === "pause-session")?.status,
      "paused",
    )

    assert.equal(store.setSessionPaused("pause-session", false), true)
    assert.deepEqual(subscriptionState(), before)
    const bundle = store.claimReminderBundle("pause-session")
    assert.ok(bundle)
    assert.deepEqual(
      bundle.batches.map(({ subscriptionId }) => subscriptionId).sort(),
      subscriptions.map(({ subscriptionId }) => subscriptionId).sort(),
    )
    assert.ok(bundle.batches.some(({ batchId }) => batchId === prebuiltBatchId))
    store.close()
  })

  test("a reminder fetched before a pause cannot be handed off after it", () => {
    const store = createStore()
    store.registerClient("pause-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "pause-client", sessionId: "late-pause", repo: "acme/repo", branch: "feature/late",
      isPrimary: true, status: "active", busyState: "idle",
    })
    const subscription = store.upsertSubscription({
      sessionId: "late-pause", repo: "acme/repo", prNumber: 31, source: "manual",
    })
    const batchId = store.createOrReplaceReminder("late-pause", subscription.subscriptionId, "Late", [], 0)
    assert.equal(store.getPendingReminder("late-pause")?.batchId, batchId)

    store.setSessionPaused("late-pause", true)
    assert.equal(store.ackReminder({ batchId, sessionId: "late-pause", state: "handed_off" }), false)
    assert.equal(store.getReminderBatchRecord(batchId)?.state, "built")

    store.setSessionPaused("late-pause", false)
    assert.equal(store.ackReminder({ batchId, sessionId: "late-pause", state: "handed_off" }), true)
    store.close()
  })

  test("pauses of sessions that never return are pruned with closed sessions", () => {
    const store = createStore()
    store.registerClient("pause-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "pause-client", sessionId: "gone", repo: "acme/repo", branch: "feature/gone",
      isPrimary: true, status: "active", busyState: "idle",
    })
    store.setSessionPaused("gone", true, 1_000)
    // Only explicit deletion starts retention; detaching keeps the session row.
    store.deleteSession("gone", 1_000)
    assert.equal(store.isSessionPaused("gone"), true)

    store.pruneClosedSessions(10_000, 5_000)
    assert.equal(store.isSessionPaused("gone"), true, "a recent pause waits for its session")
    store.pruneClosedSessions(10_000, 20_000)
    assert.equal(store.isSessionPaused("gone"), false)
    store.close()
  })

  test("ensureSessionControl recreates a missing session at the PR event high-water mark", () => {
    const store = createStore()
    store.recordBranchAssociation("acme/repo", "feature/recover", 11)
    store.insertEvents("acme/repo", 11, [
      {
        dedupeKey: "issue_comment.created:1",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Historical comment",
        payload: { commentId: 1 },
      },
      {
        dedupeKey: "issue_comment.created:2",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Another historical comment",
        payload: { commentId: 2 },
      },
    ])

    const result = store.ensureSessionControl({
      clientId: "client-recover",
      sessionId: "session-recover",
      repo: "acme/repo",
      branch: "feature/recover",
      isPrimary: true,
      busyState: "idle",
      paused: false,
    })

    assert.deepEqual(result, { created: true, superseded: 0 })
    assert.equal(store.getSession("session-recover")?.last_delivered_event_seq, 2)
    assert.equal(store.buildReminderBatch("session-recover"), null)

    store.insertEvents("acme/repo", 11, [
      {
        dedupeKey: "check.failed:build:sha-11",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed after recovery",
        payload: { name: "build" },
      },
    ])

    const batch = store.buildReminderBatch("session-recover")
    assert.ok(batch)
    assert.deepEqual(batch.events.map((event) => event.eventId), ["3"])
    store.close()
  })

  test("ensureSessionControl preserves an existing delivery cursor", () => {
    const store = createStore()
    store.registerSession({
      clientId: "client-existing",
      sessionId: "session-existing",
      repo: "acme/repo",
      branch: "feature/existing",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/existing", 12)
    store.insertEvents("acme/repo", 12, [
      {
        dedupeKey: "issue_comment.created:12",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Delivered comment",
        payload: { commentId: 12 },
      },
    ])
    const delivered = store.buildReminderBatch("session-existing")
    assert.ok(delivered)
    confirmReminder(store, delivered.batchId, "session-existing")
    store.insertEvents("acme/repo", 12, [
      {
        dedupeKey: "issue_comment.created:13",
        kind: "issue_comment.created",
        priority: "high",
        summary: "New comment",
        payload: { commentId: 13 },
      },
    ])

    const result = store.ensureSessionControl({
      clientId: "client-existing",
      sessionId: "session-existing",
      repo: "acme/repo",
      branch: "feature/existing",
      isPrimary: true,
      busyState: "idle",
      paused: false,
    })

    assert.deepEqual(result, { created: false, superseded: 0 })
    assert.equal(store.getSession("session-existing")?.last_delivered_event_seq, 1)
    const batch = store.buildReminderBatch("session-existing")
    assert.ok(batch)
    assert.deepEqual(batch.events.map((event) => event.eventId), ["2"])
    store.close()
  })

  test("ensureSessionControl resets PR state when a session changes branches", () => {
    const store = createStore()
    store.registerSession({
      clientId: "client-branch-change",
      sessionId: "session-branch-change",
      repo: "acme/repo",
      branch: "feature/old",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/old", 13)
    store.insertEvents("acme/repo", 13, [
      {
        dedupeKey: "issue_comment.created:old",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Old branch comment",
        payload: { commentId: 13 },
      },
    ])
    assert.ok(store.buildReminderBatch("session-branch-change"))

    store.recordBranchAssociation("acme/repo", "feature/new", 14)
    store.insertEvents("acme/repo", 14, [
      {
        dedupeKey: "issue_comment.created:historical-new",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Historical new branch comment",
        payload: { commentId: 14 },
      },
    ])

    store.ensureSessionControl({
      clientId: "client-branch-change",
      sessionId: "session-branch-change",
      repo: "acme/repo",
      branch: "feature/new",
      isPrimary: true,
      busyState: "idle",
      paused: false,
    })

    const session = store.getSession("session-branch-change")
    assert.equal(session?.pr_number, 14)
    assert.equal(session?.last_delivered_event_seq, 2)
    assert.equal(store.getPendingReminder("session-branch-change"), null)

    store.insertEvents("acme/repo", 14, [
      {
        dedupeKey: "check.failed:new:sha-14",
        kind: "check.failed",
        priority: "high",
        summary: "New branch check failed",
        payload: { name: "build" },
      },
    ])
    const batch = store.buildReminderBatch("session-branch-change")
    assert.ok(batch)
    assert.deepEqual(batch.events.map((event) => event.eventId), ["3"])
    store.close()
  })

  test("global disable flag defaults to false and persists when toggled", () => {
    const store = createStore()

    // Default is false.
    assert.equal(store.isGloballyDisabled(), false)

    // Setting to true persists.
    store.setGloballyDisabled(true)
    assert.equal(store.isGloballyDisabled(), true)

    // Setting to false clears.
    store.setGloballyDisabled(false)
    assert.equal(store.isGloballyDisabled(), false)

    // Idempotent: setting the same value twice is fine.
    store.setGloballyDisabled(true)
    store.setGloballyDisabled(true)
    assert.equal(store.isGloballyDisabled(), true)

    store.close()
  })

  test("global disable flag survives across store instances (same db file)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)

    const first = new StateStore(dbPath)
    first.setGloballyDisabled(true)
    first.close()

    const second = new StateStore(dbPath)
    assert.equal(second.isGloballyDisabled(), true)
    second.close()
  })

  test("restart recovery prunes stale leases and makes uncertain handoffs retryable", () => {
    const store = createStore()

    // Simulate a previous daemon session: register client, session, PR, events, and a batch.
    store.registerClient("client-old", { pid: 111, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-old",
      sessionId: "session-restart",
      repo: "acme/repo",
      branch: "feature/restart",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/restart", 20)
    store.insertEvents("acme/repo", 20, [
      {
        dedupeKey: "check.failed:ci:sha-20",
        kind: "check.failed",
        priority: "high",
        summary: "Check failed: ci",
        payload: { name: "ci" },
      },
    ])

    // Build a batch and mark it handed_off (simulating crash mid-delivery).
    const batch = store.buildReminderBatch("session-restart")
    assert.ok(batch)
    store.ackReminder({
      batchId: batch.batchId,
      sessionId: "session-restart",
      state: "handed_off",
    })

    // Verify pre-recovery state.
    assert.equal(store.countActiveClients(), 1)
    assert.equal(store.getPendingReminder("session-restart"), null)

    // Simulate daemon restart.
    const recovery = store.recoverFromRestart()

    // Stale client leases should be pruned.
    assert.equal(recovery.prunedClients, 1)
    assert.equal(store.countActiveClients(), 0)

    // The uncertain handoff survives durably but cannot be injected while detached.
    assert.equal(recovery.resetBatches, 1)
    assert.equal(store.getReminderBatchRecord(batch.batchId)?.state, "failed")

    // Session, watcher state, and reminder cursor survive without an owner.
    assert.equal(recovery.dedupedSessions, 0)
    assert.equal(recovery.recoveredSessions, 1)
    assert.equal(store.getSession("session-restart")?.status, "detached")
    assert.equal(store.getPendingReminder("session-restart"), null)

    // Reattachment revives delivery from the retained cursor.
    store.registerClient("client-new", { pid: 222, projectRoot: "/tmp/project" })
    store.ensureSessionControl({
      clientId: "client-new",
      sessionId: "session-restart",
      repo: "acme/repo",
      branch: "feature/restart",
      isPrimary: true,
      busyState: "idle",
      paused: false,
    })
    const rebuilt = store.buildReminderBatch("session-restart")
    assert.ok(rebuilt)
    assert.equal(rebuilt.events.length, 1)

    store.close()
  })

  test("updateSessionState revives a closed session when busyState is provided", () => {
    const store = createStore()
    store.registerClient("client-revival", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-revival", sessionId: "revive-ses", repo: "acme/repo",
      branch: "feature/x", isPrimary: true, status: "active", busyState: "idle",
    })

    // Simulate supersession closing the session.
    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed' WHERE session_id = 'revive-ses'`).run()
    assert.equal(store.getSession("revive-ses")?.status, "closed")

    // A busyState update should revive it.
    const result = store.updateSessionState({ sessionId: "revive-ses", busyState: "busy" })
    assert.deepEqual(result, { updated: true, revived: true })
    assert.equal(store.getSession("revive-ses")?.status, "active")
    assert.equal(store.getSession("revive-ses")?.busy_state, "busy")

    store.close()
  })

  test("updateSessionState on active session does not set revived", () => {
    const store = createStore()
    store.registerClient("client-no-revival", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-no-revival", sessionId: "active-ses", repo: "acme/repo",
      branch: "feature/y", isPrimary: true, status: "active", busyState: "idle",
    })

    const result = store.updateSessionState({ sessionId: "active-ses", busyState: "busy" })
    assert.deepEqual(result, { updated: true, revived: false })
    assert.equal(store.getSession("active-ses")?.status, "active")

    store.close()
  })

  test("updateSessionState on unknown session returns updated:false", () => {
    const store = createStore()
    const result = store.updateSessionState({ sessionId: "does-not-exist", busyState: "busy" })
    assert.deepEqual(result, { updated: false, revived: false })
    store.close()
  })

  test("last_activity_at: registerSession sets it to now", () => {
    const store = createStore()
    const now = 1_000_000
    store.registerClient("client-a", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-a",
        sessionId: "session-a",
        repo: "acme/repo",
        branch: "feature/a",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now,
    )
    const session = store.getSession("session-a")
    assert.ok(session)
    assert.equal(session.last_activity_at, now)
    store.close()
  })

  test("last_activity_at: updateSessionState bumps it", () => {
    const store = createStore()
    const createdAt = 1_000_000
    const updateAt = 2_000_000
    store.registerClient("client-b", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-b",
        sessionId: "session-b",
        repo: "acme/repo",
        branch: "feature/b",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      createdAt,
    )

    store.updateSessionState({ sessionId: "session-b", busyState: "busy" }, updateAt)

    const session = store.getSession("session-b")
    assert.ok(session)
    assert.equal(session.last_activity_at, updateAt)
    store.close()
  })

  test("last_activity_at: recordBranchAssociation does NOT bump it", () => {
    const store = createStore()
    const createdAt = 1_000_000
    const branchAssocAt = 5_000_000
    store.registerClient("client-c", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-c",
        sessionId: "session-c",
        repo: "acme/repo",
        branch: "feature/c",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      createdAt,
    )

    store.recordBranchAssociation("acme/repo", "feature/c", 42, branchAssocAt)

    const session = store.getSession("session-c")
    assert.ok(session)
    // last_activity_at must NOT have been touched by branch discovery.
    assert.equal(session.last_activity_at, createdAt)
    store.close()
  })

  test("last_activity_at: updateDeliveredEventSeq (via ack) does NOT bump it", () => {
    const store = createStore()
    const createdAt = 1_000_000
    store.registerClient("client-d", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-d",
        sessionId: "session-d",
        repo: "acme/repo",
        branch: "feature/d",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      createdAt,
    )
    store.recordBranchAssociation("acme/repo", "feature/d", 55, createdAt)
    store.insertEvents("acme/repo", 55, [
      {
        dedupeKey: "issue_comment.created:1",
        kind: "issue_comment.created",
        priority: "high",
        summary: "hello",
        payload: {},
      },
    ])
    const batch = store.buildReminderBatch("session-d")
    assert.ok(batch)

    // Confirmed ack runs updateDeliveredEventSeq internally.
    confirmReminder(store, batch.batchId, "session-d")

    const session = store.getSession("session-d")
    assert.ok(session)
    // last_activity_at must NOT have been touched by ack / delivery cursor.
    assert.equal(session.last_activity_at, createdAt)
    store.close()
  })

  test("last_activity_at: setSessionPaused does NOT bump it", () => {
    const store = createStore()
    const createdAt = 1_000_000
    store.registerClient("client-e", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-e",
        sessionId: "session-e",
        repo: "acme/repo",
        branch: "feature/e",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      createdAt,
    )

    store.setSessionPaused("session-e", true)

    const session = store.getSession("session-e")
    assert.ok(session)
    // Pausing is not "user activity" — it must not refresh the staleness clock.
    assert.equal(session.last_activity_at, createdAt)
    store.close()
  })

  test("reapStaleSessions: fresh session not reaped, stale active session reaped", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r1", { pid: 1, projectRoot: "/tmp/p" })

    // Fresh session registered "now".
    store.registerSession(
      {
        clientId: "client-r1",
        sessionId: "session-fresh",
        repo: "acme/repo",
        branch: "feature/fresh",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now,
    )

    // Stale session registered "threshold + 1ms" ago.
    store.registerSession(
      {
        clientId: "client-r1",
        sessionId: "session-stale",
        repo: "acme/repo",
        branch: "feature/stale",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - threshold - 1,
    )

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 1)

    assert.equal(store.getSession("session-fresh")?.status, "active")
    assert.equal(store.getSession("session-stale")?.status, "detached")
    store.close()
  })

  test("reapStaleSessions: stale paused session is also reaped", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r2", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-r2",
        sessionId: "session-paused-stale",
        repo: "acme/repo",
        branch: "feature/ps",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - threshold - 10_000,
    )
    store.setSessionPaused("session-paused-stale", true)

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 1)
    assert.equal(store.getSession("session-paused-stale")?.status, "detached")
    store.close()
  })

  test("reapStaleSessions: already-closed session is not re-updated", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r3", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-r3",
        sessionId: "session-already-closed",
        repo: "acme/repo",
        branch: "feature/ac",
        isPrimary: true,
        status: "closed",
        busyState: "idle",
      },
      now - threshold - 10_000,
    )

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 0)
    store.close()
  })

  test("reapStaleSessions: boundary (strict <) — session exactly at cutoff is NOT reaped", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r4", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-r4",
        sessionId: "session-boundary",
        repo: "acme/repo",
        branch: "feature/b",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - threshold, // last_activity_at === cutoff
    )

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 0)
    assert.equal(store.getSession("session-boundary")?.status, "active")
    store.close()
  })

  test("reapStaleSessions: oldestAgeMs returns null when no non-closed sessions remain", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r5", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-r5",
        sessionId: "session-only",
        repo: "acme/repo",
        branch: "feature/only",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - threshold - 1,
    )

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 1)
    assert.equal(result.oldestAgeMs, null)
    store.close()
  })

  test("reapStaleSessions: oldestAgeMs reflects age of oldest surviving session", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r6", { pid: 1, projectRoot: "/tmp/p" })
    // Two fresh sessions, one "older" but still fresh.
    store.registerSession(
      {
        clientId: "client-r6",
        sessionId: "session-youngest",
        repo: "acme/repo",
        branch: "feature/y",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - 1_000,
    )
    store.registerSession(
      {
        clientId: "client-r6",
        sessionId: "session-oldest-fresh",
        repo: "acme/repo",
        branch: "feature/of",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - 60_000,
    )

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 0)
    assert.equal(result.oldestAgeMs, 60_000)
    store.close()
  })

  test("reapStaleSessions: reaping drops watcher active_session_count via refreshWatcherCounts", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000
    store.registerClient("client-r7", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-r7",
        sessionId: "session-watched",
        repo: "acme/repo",
        branch: "feature/w",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      now - threshold - 10_000,
    )
    store.recordBranchAssociation("acme/repo", "feature/w", 42, now - threshold - 10_000)

    // Before reap: the PR watcher should count our one session.
    const beforeTargets = store.listPrWatchTargets(now - threshold - 5_000)
    assert.equal(beforeTargets.length, 1)
    assert.equal(beforeTargets[0]?.active_session_count, 1)

    store.reapStaleSessions(threshold, now)

    // After reap: the session is closed, so the watcher has no active sessions.
    const afterTargets = store.listPrWatchTargets(now)
    assert.equal(afterTargets.length, 0)
    store.close()
  })

  test("reapStaleSessions: lastReapAt/lastReapCount recorded even when nothing reaped", () => {
    const store = createStore()
    const threshold = 6 * 60 * 60 * 1000
    const now = 10_000_000_000

    assert.equal(store.getLastReapAt(), null)
    assert.equal(store.getLastReapCount(), 0)

    const result = store.reapStaleSessions(threshold, now)
    assert.equal(result.reaped, 0)
    assert.equal(store.getLastReapAt(), now)
    assert.equal(store.getLastReapCount(), 0)

    // Second sweep with a session that needs reaping.
    const later = now + 1_000
    store.registerClient("client-r8", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession(
      {
        clientId: "client-r8",
        sessionId: "session-gone",
        repo: "acme/repo",
        branch: "feature/g",
        isPrimary: true,
        status: "active",
        busyState: "idle",
      },
      later - threshold - 1,
    )

    const result2 = store.reapStaleSessions(threshold, later)
    assert.equal(result2.reaped, 1)
    assert.equal(store.getLastReapAt(), later)
    assert.equal(store.getLastReapCount(), 1)
    store.close()
  })

  test("registerSession returns {created: true} for a fresh row", () => {
    const store = createStore()
    store.registerClient("client-re-1", { pid: 1, projectRoot: "/tmp/project" })

    const result = store.registerSession({
      clientId: "client-re-1",
      sessionId: "session-fresh",
      repo: "acme/repo",
      branch: "feature/fresh",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    assert.deepEqual(result, { created: true, superseded: 0 })

    store.close()
  })

  test("registerSession returns {created: false} when re-registering the same session", () => {
    const store = createStore()
    store.registerClient("client-re-2", { pid: 2, projectRoot: "/tmp/project" })

    const first = store.registerSession({
      clientId: "client-re-2",
      sessionId: "session-reattach",
      repo: "acme/repo",
      branch: "feature/reattach",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    assert.deepEqual(first, { created: true, superseded: 0 })

    const second = store.registerSession({
      clientId: "client-re-2",
      sessionId: "session-reattach",
      repo: "acme/repo",
      branch: "feature/reattach",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    assert.deepEqual(second, { created: false, superseded: 0 })

    store.close()
  })

  test("recordBranchAssociation on fresh PR with existing events skips replay by advancing cursor", () => {
    const store = createStore()
    store.registerClient("client-re-3", { pid: 3, projectRoot: "/tmp/project" })

    // Simulate a prior daemon run having recorded events for PR #42. The session does
    // not yet exist — these events are historical from the perspective of the session
    // we're about to attach.
    store.recordBranchAssociation("acme/repo", "feature/skip-replay", 42)
    store.insertEvents("acme/repo", 42, [
      {
        dedupeKey: "event-1",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Historical event 1",
        payload: {},
      },
      {
        dedupeKey: "event-2",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Historical event 2",
        payload: {},
      },
    ])

    // Now attach a fresh session to the same branch; recordBranchAssociation runs again
    // as part of the discovery path.
    store.registerSession({
      clientId: "client-re-3",
      sessionId: "session-skip-replay",
      repo: "acme/repo",
      branch: "feature/skip-replay",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/skip-replay", 42)

    // Build a reminder batch — historical events should have been skipped.
    assert.equal(store.buildReminderBatch("session-skip-replay"), null)

    // New events after association should deliver normally.
    store.insertEvents("acme/repo", 42, [
      {
        dedupeKey: "event-3",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Fresh event after attach",
        payload: {},
      },
    ])
    const batch = store.buildReminderBatch("session-skip-replay")
    assert.ok(batch)
    assert.equal(batch.events.length, 1)
    assert.equal(batch.events[0].summary, "Fresh event after attach")

    store.close()
  })

  test("recordBranchAssociation does NOT reset cursor on idempotent re-association", () => {
    const store = createStore()
    store.registerClient("client-re-4", { pid: 4, projectRoot: "/tmp/project" })

    store.registerSession({
      clientId: "client-re-4",
      sessionId: "session-idempotent",
      repo: "acme/repo",
      branch: "feature/idempotent",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/idempotent", 7)

    // Deliver and confirm an event; cursor should advance via ack.
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "evt-a",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Real delivered event",
        payload: {},
      },
    ])
    const batch = store.buildReminderBatch("session-idempotent")
    assert.ok(batch)
    confirmReminder(store, batch!.batchId, "session-idempotent")

    // Re-running association with the same PR must NOT roll the cursor backwards or
    // forwards; subsequent new events must still be delivered.
    store.recordBranchAssociation("acme/repo", "feature/idempotent", 7)
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "evt-b",
        kind: "issue_comment.created",
        priority: "high",
        summary: "Next event after re-association",
        payload: {},
      },
    ])
    const nextBatch = store.buildReminderBatch("session-idempotent")
    assert.ok(nextBatch)
    assert.equal(nextBatch.events.length, 1)
    assert.equal(nextBatch.events[0].summary, "Next event after re-association")

    store.close()
  })

  test("pruneClosedSessions: deletes closed rows older than retention, preserves recent and active", () => {
    const store = createStore()
    const now = Date.now()
    const retentionMs = 24 * 60 * 60 * 1000 // 24 h

    store.registerClient("client-prune", { pid: 1, projectRoot: "/tmp/project" })

    // Session closed a long time ago (beyond retention).
    store.registerSession({
      clientId: "client-prune", sessionId: "old-closed", repo: "acme/repo",
      branch: "old", isPrimary: true, status: "active", busyState: "idle",
    }, now - retentionMs - 1000)
    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed', updated_at = :t WHERE session_id = 'old-closed'`)
      .run({ t: now - retentionMs - 1000 })

    // Session closed recently (within retention window).
    store.registerSession({
      clientId: "client-prune", sessionId: "recent-closed", repo: "acme/repo",
      branch: "recent", isPrimary: true, status: "active", busyState: "idle",
    }, now - 1000)
    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed', updated_at = :t WHERE session_id = 'recent-closed'`)
      .run({ t: now - 1000 })

    // Active session — must never be touched.
    store.registerSession({
      clientId: "client-prune", sessionId: "still-active", repo: "acme/repo",
      branch: "active", isPrimary: true, status: "active", busyState: "idle",
    }, now)

    const pruned = store.pruneClosedSessions(retentionMs, now)
    assert.equal(pruned, 1, "only the old closed session should be pruned")
    assert.ok(!store.getSession("old-closed"), "old closed session should be gone")
    assert.ok(store.getSession("recent-closed"), "recently closed session should survive")
    assert.ok(store.getSession("still-active"), "active session must not be pruned")

    store.close()
  })

  test("pruneClosedSessions: reminder_batches cascade-deleted with session", () => {
    const store = createStore()
    const now = Date.now()
    const retentionMs = 1000 // very short for test

    store.registerClient("client-cascade", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-cascade", sessionId: "cascade-session", repo: "acme/repo",
      branch: "cascade", isPrimary: true, status: "active", busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "cascade", 99)
    store.insertEvents("acme/repo", 99, [{
      dedupeKey: "ev-cascade", kind: "issue_comment.created", priority: "high",
      summary: "cascade test", payload: {},
    }])
    // Build a reminder batch so there's a reminder_batches row.
    store.buildReminderBatch("cascade-session", now - 2000)

    // Close and age the session beyond retention.
    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed', updated_at = :t WHERE session_id = 'cascade-session'`)
      .run({ t: now - 2000 })

    const pruned = store.pruneClosedSessions(retentionMs, now)
    assert.equal(pruned, 1)
    // The reminder batch should be gone via CASCADE.
    assert.equal(store.getPendingReminder("cascade-session"), null)

    store.close()
  })

  test("pruneOrphanedPrEvents: removes events and snapshots for PRs with no active sessions", () => {
    const store = createStore()

    store.registerClient("client-orphan", { pid: 1, projectRoot: "/tmp/project" })

    // PR 1: closed session — events should be pruned.
    store.registerSession({
      clientId: "client-orphan", sessionId: "closed-ses", repo: "acme/repo",
      branch: "branch-a", isPrimary: true, status: "active", busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "branch-a", 1)
    store.saveSnapshot("acme/repo", 1, snapshot())
    store.insertEvents("acme/repo", 1, [{
      dedupeKey: "orphan-ev-1", kind: "issue_comment.created", priority: "high",
      summary: "orphaned event", payload: {},
    }])
    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed' WHERE session_id = 'closed-ses'`).run()

    // PR 2: active session — events must survive.
    store.registerSession({
      clientId: "client-orphan", sessionId: "active-ses", repo: "acme/repo",
      branch: "branch-b", isPrimary: true, status: "active", busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "branch-b", 2)
    store.insertEvents("acme/repo", 2, [{
      dedupeKey: "active-ev-1", kind: "issue_comment.created", priority: "high",
      summary: "active event", payload: {},
    }])

    const pruneAt = Date.now() + PREMIND_PR_STREAM_RETENTION_MS + 1
    store.pruneClosedSessions(0, pruneAt)
    const prunedEvents = store.pruneOrphanedPrEvents(pruneAt)
    assert.equal(prunedEvents, 1, "should prune 1 expired event for the orphaned PR")

    // PR 1 events gone, snapshot gone.
    const eventsForPr1 = (store as any).db.prepare(`SELECT COUNT(*) AS c FROM pr_events WHERE repo = 'acme/repo' AND pr_number = 1`).get() as { c: number }
    assert.equal(eventsForPr1.c, 0)
    assert.equal(store.getSnapshot("acme/repo", 1), null, "snapshot for orphaned PR should be pruned")

    // PR 2 events survive.
    const eventsForPr2 = (store as any).db.prepare(`SELECT COUNT(*) AS c FROM pr_events WHERE repo = 'acme/repo' AND pr_number = 2`).get() as { c: number }
    assert.equal(eventsForPr2.c, 1)

    store.close()
  })

  test("pruneOrphanedPrEvents: PR with mixed active+closed sessions is NOT pruned", () => {
    const store = createStore()

    store.registerClient("client-mixed", { pid: 1, projectRoot: "/tmp/project" })

    // Two sessions on the same PR: one closed, one still active.
    store.registerSession({
      clientId: "client-mixed", sessionId: "mixed-closed", repo: "acme/repo",
      branch: "mixed", isPrimary: true, status: "active", busyState: "idle",
    })
    store.registerSession({
      clientId: "client-mixed", sessionId: "mixed-active", repo: "acme/repo",
      branch: "mixed", isPrimary: false, status: "active", busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "mixed", 3)
    store.insertEvents("acme/repo", 3, [{
      dedupeKey: "mixed-ev", kind: "review.approved", priority: "high",
      summary: "mixed event", payload: {},
    }])
    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed' WHERE session_id = 'mixed-closed'`).run()

    const prunedEvents = store.pruneOrphanedPrEvents()
    assert.equal(prunedEvents, 0, "should not prune events when at least one active session exists")

    const eventsForPr3 = (store as any).db.prepare(`SELECT COUNT(*) AS c FROM pr_events WHERE repo = 'acme/repo' AND pr_number = 3`).get() as { c: number }
    assert.equal(eventsForPr3.c, 1)

    store.close()
  })

  test("countClosedSessions: counts only closed rows", () => {
    const store = createStore()
    store.registerClient("client-count", { pid: 1, projectRoot: "/tmp/project" })

    assert.equal(store.countClosedSessions(), 0)

    store.registerSession({ clientId: "client-count", sessionId: "s-active", repo: "r", branch: "b", isPrimary: true, status: "active", busyState: "idle" })
    store.registerSession({ clientId: "client-count", sessionId: "s-closed-1", repo: "r", branch: "b2", isPrimary: true, status: "active", busyState: "idle" })
    store.registerSession({ clientId: "client-count", sessionId: "s-closed-2", repo: "r", branch: "b3", isPrimary: true, status: "active", busyState: "idle" })

    ;(store as any).db.prepare(`UPDATE sessions SET status = 'closed' WHERE session_id IN ('s-closed-1', 's-closed-2')`).run()

    assert.equal(store.countClosedSessions(), 2)
    store.close()
  })

  test("same-branch sessions remain independent consumers across restart recovery", () => {
    const store = createStore()
    store.registerClient("client-shared", { pid: 1, projectRoot: "/tmp/project" })

    for (const sessionId of ["same-branch-a", "same-branch-b"]) {
      const result = store.registerSession({
        clientId: "client-shared", sessionId, repo: "acme/repo", branch: "feature/shared",
        isPrimary: true, status: "active", busyState: "idle",
      })
      assert.deepEqual(result, { created: true, superseded: 0 })
    }
    store.recordBranchAssociation("acme/repo", "feature/shared", 31)
    store.insertEvents("acme/repo", 31, [{
      dedupeKey: "shared-event-1", kind: "issue_comment.created", priority: "high",
      summary: "first shared event", payload: {},
    }])

    const firstA = store.buildReminderBatch("same-branch-a")
    const firstB = store.buildReminderBatch("same-branch-b")
    assert.ok(firstA)
    assert.ok(firstB)
    assert.deepEqual(firstA.events.map((event) => event.eventId), ["1"])
    assert.deepEqual(firstB.events.map((event) => event.eventId), ["1"])
    confirmReminder(store, firstA.batchId, "same-branch-a")

    const recovery = store.recoverFromRestart()
    assert.equal(recovery.dedupedSessions, 0)
    assert.equal(recovery.recoveredSessions, 2)
    assert.equal(store.getSession("same-branch-a")?.status, "detached")
    assert.equal(store.getSession("same-branch-b")?.status, "detached")
    assert.equal(store.getPendingReminder("same-branch-b"), null)

    store.registerClient("client-restarted", { pid: 2, projectRoot: "/tmp/project" })
    for (const sessionId of ["same-branch-a", "same-branch-b"]) {
      store.ensureSessionControl({
        clientId: "client-restarted", sessionId, repo: "acme/repo",
        branch: "feature/shared", isPrimary: true, busyState: "idle", paused: false,
      })
    }
    assert.equal(store.getPendingReminder("same-branch-b")?.batchId, firstB.batchId)
    confirmReminder(store, firstB.batchId, "same-branch-b")

    store.insertEvents("acme/repo", 31, [{
      dedupeKey: "shared-event-2", kind: "review.approved", priority: "high",
      summary: "second shared event", payload: {},
    }])
    assert.deepEqual(store.buildReminderBatch("same-branch-a")?.events.map((event) => event.eventId), ["2"])
    assert.deepEqual(store.buildReminderBatch("same-branch-b")?.events.map((event) => event.eventId), ["2"])

    store.close()
  })

  test("ensureSessionControl keeps same-branch peers active and preserves its response shape", () => {
    const store = createStore()
    store.registerClient("client-control", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-control", sessionId: "session-A", repo: "acme/repo",
      branch: "feature/x", isPrimary: true, status: "active", busyState: "idle",
    })

    const result = store.ensureSessionControl({
      clientId: "client-control", sessionId: "session-B", repo: "acme/repo",
      branch: "feature/x", isPrimary: true, busyState: "idle", paused: false,
    })

    assert.deepEqual(result, { created: true, superseded: 0 })
    assert.equal(store.getSession("session-A")?.status, "active")
    assert.equal(store.getSession("session-B")?.status, "active")
    store.close()
  })

  test("registerSession does NOT close sessions on different branches", () => {
    const store = createStore()
    store.registerClient("client-diff", { pid: 1, projectRoot: "/tmp/project" })

    store.registerSession({
      clientId: "client-diff", sessionId: "branch-a-ses", repo: "acme/repo",
      branch: "feature/a", isPrimary: true, status: "active", busyState: "idle",
    })
    const r = store.registerSession({
      clientId: "client-diff", sessionId: "branch-b-ses", repo: "acme/repo",
      branch: "feature/b", isPrimary: true, status: "active", busyState: "idle",
    })

    assert.equal(r.superseded, 0, "different branch must not be superseded")
    assert.equal(store.getSession("branch-a-ses")?.status, "active")
    assert.equal(store.getSession("branch-b-ses")?.status, "active")

    store.close()
  })

  test("registerSession re-registering the same session does not close itself", () => {
    const store = createStore()
    store.registerClient("client-idem", { pid: 1, projectRoot: "/tmp/project" })

    store.registerSession({
      clientId: "client-idem", sessionId: "session-X", repo: "acme/repo",
      branch: "feature/x", isPrimary: true, status: "active", busyState: "idle",
    })
    const r = store.registerSession({
      clientId: "client-idem", sessionId: "session-X", repo: "acme/repo",
      branch: "feature/x", isPrimary: true, status: "active", busyState: "idle",
    })

    assert.deepEqual(r, { created: false, superseded: 0 }, "idempotent re-register must not supersede itself")
    assert.equal(store.getSession("session-X")?.status, "active")

    store.close()
  })

  test("pruneOrphanedPrEvents preserves an external manual subscription", () => {
    const store = createStore()
    store.registerClient("client-external", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-external", sessionId: "manual-session", repo: "acme/repo",
      branch: "feature/local", isPrimary: true, status: "active", busyState: "idle",
    })
    store.upsertSubscription({
      sessionId: "manual-session", repo: "external/widgets", prNumber: 77, source: "manual",
    })
    store.saveSnapshot("external/widgets", 77, snapshot())
    store.insertEvents("external/widgets", 77, [{
      dedupeKey: "external-event", kind: "review.approved", priority: "high",
      summary: "external approval", payload: {},
    }])

    assert.equal(store.getSession("manual-session")?.pr_number, null)
    assert.equal(store.pruneOrphanedPrEvents(), 0)
    assert.ok(store.getSnapshot("external/widgets", 77))
    assert.equal(store.listUndeliveredEvents("manual-session").length, 1)
    store.close()
  })
  test("rejecting an automatic PR clears legacy reminder delivery", () => {
    const store = createStore()
    store.registerClient("client-reject", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-reject", sessionId: "session-reject", repo: "acme/repo",
      branch: "feature/reject", isPrimary: true, status: "active", busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/reject", 42)
    assert.equal(store.unsubscribe("session-reject", "acme/repo", 42), true)
    store.insertEvents("acme/repo", 42, [{
      dedupeKey: "legacy-foreign-event", kind: "review.approved", priority: "high",
      summary: "legacy foreign event", payload: {},
    }])
    assert.ok(store.buildReminderBatch("session-reject"))

    store.rejectAutomaticPullRequest("session-reject", "acme/repo", 42)

    assert.equal(store.getSession("session-reject")?.pr_number, null)
    assert.equal(store.getPendingReminder("session-reject"), null)
    assert.equal(store.buildReminderBatch("session-reject"), null)
    store.close()
  })

  test("failed acknowledgement cannot retarget a rejected legacy handoff", () => {
    const store = createStore()
    store.registerClient("client-retarget", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-retarget",
      sessionId: "session-retarget",
      repo: "acme/repo",
      branch: "feature/retarget",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/retarget", 7)
    assert.equal(store.unsubscribe("session-retarget", "acme/repo", 7), true)
    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "legacy-retarget-event",
        kind: "review.approved",
        priority: "high",
        summary: "legacy PR 7 event",
        payload: {},
      },
    ])
    const batch = store.buildReminderBatch("session-retarget")
    assert.ok(batch)
    const bundle = store.claimReminderBundle("session-retarget")
    assert.ok(bundle)

    store.rejectAutomaticPullRequest("session-retarget", "acme/repo", 7)
    store.recordBranchAssociation("acme/repo", "feature/retarget", 8)
    assert.equal(
      store.ackReminderBundle({
        sessionId: "session-retarget",
        handoffId: bundle.handoffId,
        state: "failed",
      }),
      1,
    )

    assert.equal(store.getReminderBatchRecord(batch.batchId), null)
    assert.equal(store.claimReminderBundle("session-retarget"), null)
    store.close()
  })

  test("scopes event deduplication to repository and pull request", () => {
    const store = createStore()
    const event = {
      dedupeKey: "shared-dedupe-key", kind: "check.failed" as const, priority: "high" as const,
      summary: "same upstream identity", payload: {},
    }

    store.insertEvents("acme/one", 1, [event])
    store.insertEvents("acme/two", 1, [event])
    store.insertEvents("acme/one", 2, [event])
    store.insertEvents("acme/one", 1, [event])

    const rows = ((store as any).db
      .prepare(`SELECT repo, pr_number, dedupe_key FROM pr_events ORDER BY seq`)
      .all() as Array<{ repo: string; pr_number: number; dedupe_key: string }>)
      .map((row) => ({ ...row }))
    assert.deepEqual(rows, [
      { repo: "acme/one", pr_number: 1, dedupe_key: "shared-dedupe-key" },
      { repo: "acme/two", pr_number: 1, dedupe_key: "shared-dedupe-key" },
      { repo: "acme/one", pr_number: 2, dedupe_key: "shared-dedupe-key" },
    ])
    store.close()
  })

  test("inactive subscriptions hide stale batches and lifecycle deactivation cancels them", () => {
    const store = createStore()
    store.registerClient("client-batches", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "client-batches", sessionId: "batch-session", repo: "acme/repo",
      branch: "feature/batches", isPrimary: true, status: "active", busyState: "idle",
    })

    const manual = store.upsertSubscription({
      sessionId: "batch-session", repo: "external/repo", prNumber: 10, source: "manual",
    })
    store.saveSnapshot("external/repo", 10, { ...snapshot(), checks: [{ name: "manual", state: "FAILURE" }] })
    store.insertEvents("external/repo", 10, [{
      dedupeKey: "manual-event", kind: "check.failed", priority: "high",
      summary: "manual event", payload: { name: "manual", headSha: "sha-7" },
    }])
    const staleBatch = store.buildReminderBatchForSubscription(manual.subscriptionId)
    assert.ok(staleBatch)
    assert.match(staleBatch.reminderText, /observation-only/i)
    assert.match(staleBatch.reminderText, /Do not edit, push to, rebase, merge, or comment on this PR/)
    assert.match(staleBatch.reminderText, /Observation-only CI\/conflict update/)
    ;(store as any).db
      .prepare(`UPDATE session_subscriptions SET state = 'unsubscribed' WHERE subscription_id = ?`)
      .run(manual.subscriptionId)
    assert.equal(store.getPendingReminder("batch-session"), null)
    assert.equal((store as any).db.prepare(`SELECT COUNT(*) AS count FROM reminder_batches`).get().count, 1)

    store.upsertSubscription({
      sessionId: "batch-session", repo: "external/repo", prNumber: 10, source: "manual",
    })
    assert.equal(store.unsubscribe("batch-session", "external/repo", 10), true)
    assert.equal((store as any).db.prepare(`SELECT COUNT(*) AS count FROM reminder_batches`).get().count, 0)

    const automatic = store.upsertSubscription({
      sessionId: "batch-session", repo: "acme/repo", prNumber: 11, source: "automatic",
    })
    store.insertEvents("acme/repo", 11, [{
      dedupeKey: "automatic-event", kind: "check.failed", priority: "high",
      summary: "automatic event", payload: {},
    }])
    assert.ok(store.buildReminderBatchForSubscription(automatic.subscriptionId))
    assert.equal(store.deactivateAutomaticSubscriptions("batch-session"), 1)
    assert.equal(store.getPendingReminder("batch-session"), null)
    assert.equal((store as any).db.prepare(`SELECT COUNT(*) AS count FROM reminder_batches`).get().count, 0)
    store.close()
  })


  test("migrates pr_events.detail_file_path -> reference_link on existing databases", () => {
    // Build a database that mimics the pre-rename schema, then open it with
    // StateStore and verify the column got renamed in-place. We use the same
    // built-in node:sqlite driver StateStore uses, so the test needs no extra
    // (and intentionally absent) better-sqlite3 dependency.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)

    // Hand-craft the legacy schema with the old column name.
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE pr_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        dedupe_key TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        priority TEXT NOT NULL,
        summary TEXT NOT NULL,
        detail_file_path TEXT,
        payload_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `)
    legacy.prepare(
      `INSERT INTO pr_events (seq, repo, pr_number, dedupe_key, kind, priority, summary, detail_file_path, payload_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(41, "acme/repo", 1, "k:1", "check.queued", "low", "stale entry", "https://github.com/acme/repo/runs/1", "{}", 0)
    legacy.prepare(`UPDATE sqlite_sequence SET seq = 50 WHERE name = 'pr_events'`).run()
    legacy.close()

    // Opening the StateStore should run the migration.
    const store = new StateStore(dbPath)
    const columns = (store as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ name: string }> } } })
      .db.prepare(`PRAGMA table_info(pr_events)`)
      .all()
    assert.ok(columns.some((c) => c.name === "reference_link"), "reference_link column should exist after migration")
    assert.ok(!columns.some((c) => c.name === "detail_file_path"), "detail_file_path column should be gone")

    // The pre-existing row's data and sequence should survive both migrations.
    const row = (store as unknown as { db: { prepare: (sql: string) => { get: () => { seq: number; reference_link: string } | undefined } } })
      .db.prepare(`SELECT seq, reference_link FROM pr_events WHERE dedupe_key = 'k:1'`)
      .get()
    assert.equal(row?.seq, 41)
    assert.equal(row?.reference_link, "https://github.com/acme/repo/runs/1")

    store.insertEvents("other/repo", 1, [{
      dedupeKey: "k:1", kind: "check.queued", priority: "low", summary: "new scope", payload: {},
    }])
    const migratedRows = ((store as any).db
      .prepare(`SELECT seq, repo, pr_number FROM pr_events ORDER BY seq`)
      .all() as Array<{ seq: number; repo: string; pr_number: number }>)
      .map((row) => ({ ...row }))
    assert.deepEqual(migratedRows, [
      { seq: 41, repo: "acme/repo", pr_number: 1 },
      { seq: 51, repo: "other/repo", pr_number: 1 },
    ])

    store.close()
    const reopened = new StateStore(dbPath)
    const reopenedCount = (reopened as any).db.prepare(`SELECT COUNT(*) AS count FROM pr_events`).get().count
    assert.equal(reopenedCount, 2)
    reopened.close()
  })

  test("migrates legacy subscriptions to an observe-only policy", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)
    const seeded = new StateStore(dbPath)
    seeded.registerClient("client-policy-migration", { pid: 1, projectRoot: "/repo" })
    seeded.registerSession({
      clientId: "client-policy-migration", sessionId: "session-policy-migration", repo: "acme/repo",
      branch: "feature/policy", isPrimary: true, status: "active", busyState: "idle",
    })
    seeded.close()

    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      DROP TABLE session_subscriptions;
      CREATE TABLE session_subscriptions (
        subscription_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        source TEXT NOT NULL,
        state TEXT NOT NULL,
        last_delivered_event_seq INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(session_id, repo, pr_number)
      );
    `)
    legacy.prepare(`
      INSERT INTO session_subscriptions (subscription_id, session_id, repo, pr_number, source, state, last_delivered_event_seq, created_at, updated_at)
      VALUES ('legacy-subscription', 'session-policy-migration', 'acme/repo', 7, 'automatic', 'active', 0, 1, 1)
    `).run()
    legacy.close()

    const store = new StateStore(dbPath)
    assert.deepEqual(
      store.getSubscription("session-policy-migration", "acme/repo", 7) && [
        store.getSubscription("session-policy-migration", "acme/repo", 7)!.ownership,
        store.getSubscription("session-policy-migration", "acme/repo", 7)!.policy,
        store.getSubscription("session-policy-migration", "acme/repo", 7)!.authorizationMode,
        store.getSubscription("session-policy-migration", "acme/repo", 7)!.writePolicy,
      ],
      ["unknown", "observe-only", "infer-owner", "observe-only"],
    )
    store.close()
  })

  test("repairs authorization modes after an interrupted migration", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)
    const seeded = new StateStore(dbPath)
    seeded.registerClient("migration-client", { pid: 1, projectRoot: "/repo" })
    seeded.registerSession({
      clientId: "migration-client", sessionId: "migration-session", repo: "acme/repo",
      branch: "feature/migration", isPrimary: true, status: "active", busyState: "idle",
    })
    seeded.upsertSubscription({
      sessionId: "migration-session", repo: "acme/repo", prNumber: 7, source: "automatic",
    })
    seeded.upsertSubscription({
      sessionId: "migration-session", repo: "acme/repo", prNumber: 8, source: "manual", writePolicy: "user-authorized",
    })
    seeded.close()
    const interrupted = new DatabaseSync(dbPath)
    interrupted.function("premind_expected_storage_epoch", () => 1)
    interrupted.exec("UPDATE session_subscriptions SET authorization_mode = 'explicit-observe'")
    interrupted.close()
    const repaired = new StateStore(dbPath)
    assert.equal(repaired.getSubscription("migration-session", "acme/repo", 7)?.authorizationMode, "infer-owner")
    assert.equal(repaired.getSubscription("migration-session", "acme/repo", 8)?.authorizationMode, "explicit-user-authorized")
    repaired.close()
  })


  test("migration is idempotent and a no-op on a fresh database", () => {
    // First open creates the new schema directly.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)

    const store = new StateStore(dbPath)
    store.close()

    // Second open should re-run migrate() without throwing.
    const reopened = new StateStore(dbPath)
    const columns = (reopened as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ name: string }> } } })
      .db.prepare(`PRAGMA table_info(pr_events)`)
      .all()
    assert.ok(columns.some((c) => c.name === "reference_link"))
    const subscriptionColumns = (reopened as unknown as { db: { prepare: (sql: string) => { all: () => Array<{ name: string }> } } })
      .db.prepare(`PRAGMA table_info(session_subscriptions)`)
      .all()
    assert.ok(subscriptionColumns.some((c) => c.name === "ownership"))
    assert.ok(subscriptionColumns.some((c) => c.name === "policy"))
    assert.ok(subscriptionColumns.some((c) => c.name === "authorization_mode"))
    reopened.close()
  })

  test("insertEvents stores local file path for body-rich events and GitHub URL for check events", () => {
    const store = createStore()

    store.registerClient("client-1", { pid: 1, projectRoot: "/tmp/p" })
    store.registerSession({
      clientId: "client-1",
      sessionId: "session-1",
      repo: "acme/repo",
      branch: "feature/x",
      isPrimary: true,
      status: "active",
      busyState: "idle",
    })
    store.recordBranchAssociation("acme/repo", "feature/x", 7)
    store.saveSnapshot("acme/repo", 7, snapshot())

    store.insertEvents("acme/repo", 7, [
      {
        dedupeKey: "issue_comment.created:11",
        kind: "issue_comment.created",
        priority: "high",
        summary: "New issue comment from bob",
        referenceLink: "https://github.com/acme/repo/pull/7",
        payload: { commentId: 11, user: "bob", body: "looks good" },
      },
      {
        dedupeKey: "check.queued:lint:sha-7",
        kind: "check.queued",
        priority: "low",
        summary: "Check queued: lint",
        referenceLink: "https://github.com/acme/repo/actions/runs/123/job/456",
        payload: { name: "lint", state: "pending" },
      },
    ])

    const rows = (store as unknown as {
      db: {
        prepare: (sql: string) => { all: () => Array<{ kind: string; reference_link: string | null }> }
      }
    })
      .db.prepare(`SELECT kind, reference_link FROM pr_events WHERE repo = 'acme/repo' ORDER BY seq ASC`)
      .all()

    assert.equal(rows.length, 2)
    const issueRow = rows.find((r) => r.kind === "issue_comment.created")
    const checkRow = rows.find((r) => r.kind === "check.queued")

    // issue_comment.* gets a local file path (writer wrote a file).
    assert.ok(issueRow?.reference_link?.endsWith(".json"), `expected local path, got ${issueRow?.reference_link}`)
    assert.ok(issueRow?.reference_link?.includes("issue_comment.created"))

    // check.* falls back to the GitHub URL.
    assert.equal(
      checkRow?.reference_link,
      "https://github.com/acme/repo/actions/runs/123/job/456",
      "check events should retain the GitHub URL as their reference_link",
    )

    store.close()
  })

  test("persists a worktree binding independently from the legacy session branch", () => {
    const store = createStore()
    store.registerClient("client-worktree", { pid: 1, projectRoot: "/repo" })
    store.registerSession({
      clientId: "client-worktree", sessionId: "session-worktree", repo: "acme/repo",
      branch: "main", isPrimary: true, status: "active", busyState: "idle",
    })

    const binding = store.upsertWorktreeBinding({
      sessionId: "session-worktree",
      root: "/repo/.trees/asdf",
      gitDir: "/repo/.git/worktrees/asdf",
      repo: "acme/repo",
      branch: "feature/asdf",
      headSha: "abc123",
      state: "waiting_for_pr",
    }, 1_000)

    assert.equal(binding.root, "/repo/.trees/asdf")
    assert.equal(binding.branch, "feature/asdf")
    assert.equal(binding.updatedAt, 1_000)
    assert.equal(store.getSession("session-worktree")?.branch, "main")

    store.close()
  })

  test("keeps manual subscriptions across automatic worktree changes", () => {
    const store = createStore()
    store.registerClient("client-subscriptions", { pid: 1, projectRoot: "/repo" })
    store.registerSession({
      clientId: "client-subscriptions", sessionId: "session-subscriptions", repo: "acme/repo",
      branch: "feature/asdf", isPrimary: true, status: "active", busyState: "idle",
    })

    store.upsertSubscription({
      sessionId: "session-subscriptions", repo: "acme/repo", prNumber: 13, source: "automatic",
    })
    const upgraded = store.upsertSubscription({
      sessionId: "session-subscriptions", repo: "acme/repo", prNumber: 13, source: "manual",
    })
    store.upsertSubscription({
      sessionId: "session-subscriptions", repo: "other/repo", prNumber: 42, source: "manual",
    })

    assert.equal(upgraded.source, "manual")
    assert.equal(upgraded.ownership, "unknown")
    assert.equal(upgraded.policy, "observe-only")
    assert.equal(store.listSessionSubscriptions("session-subscriptions", "active").length, 2)

    store.deactivateAutomaticSubscriptions("session-subscriptions")
    assert.equal(store.getSubscription("session-subscriptions", "acme/repo", 13)?.state, "active")
    assert.equal(store.getSubscription("session-subscriptions", "other/repo", 42)?.state, "active")

    assert.equal(store.unsubscribe("session-subscriptions", "other/repo", 42), true)
    assert.equal(store.getSubscription("session-subscriptions", "other/repo", 42)?.state, "unsubscribed")

    const optOut = {
      sessionId: "session-subscriptions", gitDir: "/repo/.git/worktrees/asdf",
      repo: "acme/repo", branch: "feature/asdf", prNumber: 13,
    }
    store.recordAutomaticSubscriptionOptOut(optOut)
    assert.equal(store.hasAutomaticSubscriptionOptOut(optOut), true)
    store.close()
  })

  test("uses an active worktree binding for branch watches and subscriptions for PR watches", () => {
    const store = createStore()
    store.registerClient("client-watch-targets", { pid: 1, projectRoot: "/repo" })
    store.registerSession({
      clientId: "client-watch-targets", sessionId: "session-watch-targets", repo: "acme/repo",
      branch: "legacy-branch", isPrimary: true, status: "active", busyState: "idle",
    })
    store.upsertWorktreeBinding({
      sessionId: "session-watch-targets",
      root: "/repo/.trees/feature",
      gitDir: "/repo/.git/worktrees/feature",
      repo: "acme/repo",
      branch: "feature-branch",
      headSha: "abc123",
      state: "waiting_for_pr",
    })
    store.ensureBranchWatcher("acme/repo", "feature-branch")

    assert.deepEqual(
      store.listBranchWatchTargets().map((target) => [target.repo, target.branch]),
      [["acme/repo", "feature-branch"]],
    )

    store.upsertSubscription({
      sessionId: "session-watch-targets", repo: "other/repo", prNumber: 42, source: "manual",
    })
    assert.deepEqual(
      store.listPrWatchTargets().map((target) => [target.repo, target.pr_number]),
      [["other/repo", 42]],
    )

    store.unsubscribe("session-watch-targets", "other/repo", 42)
    assert.deepEqual(store.listPrWatchTargets(), [])
    store.close()
  })

  test("daemon demand follows durable subscriptions instead of stale session rows", () => {
    const store = createStore()
    store.registerClient("client-demand", { pid: 1, projectRoot: "/repo" })
    store.registerSession({
      clientId: "client-demand", sessionId: "session-demand", repo: "acme/repo",
      branch: "feature/demand", isPrimary: true, status: "active", busyState: "idle",
    })
    store.upsertSubscription({
      sessionId: "session-demand", repo: "external/repo", prNumber: 99, source: "manual",
    })
    store.releaseClient("client-demand")
    assert.equal(store.hasDaemonDemand(), true)

    store.unregisterSession("session-demand")
    store.unsubscribe("session-demand", "external/repo", 99)
    assert.equal(store.hasDaemonDemand(), false)
    store.close()
  })

  // Liveness probes evaluate demand on every request, so a storm of launchers
  // must not turn each probe into a full rewrite of the watcher tables.
  test("evaluating daemon demand is read-only and still sees branch-only demand", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    const store = new StateStore(dbPath)
    store.registerClient("client-branch-demand", { pid: 1, projectRoot: "/repo" })
    store.registerSession({
      clientId: "client-branch-demand", sessionId: "session-branch-demand", repo: "acme/repo",
      branch: "legacy-branch", isPrimary: true, status: "active", busyState: "idle",
    })
    store.upsertWorktreeBinding({
      sessionId: "session-branch-demand", root: "/repo/.trees/feature",
      gitDir: "/repo/.git/worktrees/feature", repo: "acme/repo", branch: "feature-branch",
      headSha: "abc123", state: "waiting_for_pr",
    })
    store.ensureBranchWatcher("acme/repo", "feature-branch")
    store.releaseClient("client-branch-demand")

    const reader = new DatabaseSync(dbPath)
    const watcherRows = () => reader.prepare(`SELECT * FROM branch_watchers ORDER BY repo, branch`).all()
    const before = watcherRows()
    assert.equal(store.hasDaemonDemand(Date.now() + 60_000), true)
    assert.deepEqual(watcherRows(), before)

    store.unregisterSession("session-branch-demand")
    assert.equal(store.hasDaemonDemand(), false)
    reader.close()
    store.close()
  })

  test("session summaries use a fixed number of queries regardless of session count", () => {
    const preparedStatementsFor = (sessionCount: number) => {
      const store = createStore()
      store.registerClient("client-summaries", { pid: 1, projectRoot: "/repo" })
      for (let index = 0; index < sessionCount; index++) {
        const sessionId = `session-summaries-${index}`
        store.registerSession({
          clientId: "client-summaries", sessionId, repo: "acme/repo",
          branch: `feature/${index}`, isPrimary: false, status: "active", busyState: "idle",
        })
        store.upsertWorktreeBinding({
          sessionId, root: `/repo/.trees/${index}`, gitDir: `/repo/.git/worktrees/${index}`,
          repo: "acme/repo", branch: `feature/${index}`, headSha: "abc123", state: "waiting_for_pr",
        })
        store.upsertSubscription({ sessionId, repo: "acme/repo", prNumber: index + 1, source: "manual" })
      }
      store.setSessionPaused("session-summaries-0", true)
      const db = (store as unknown as { db: DatabaseSync }).db
      const prepare = db.prepare.bind(db)
      let prepared = 0
      db.prepare = (sql: string) => {
        prepared++
        return prepare(sql)
      }
      const summaries = store.listSessionSummaries()
      db.prepare = prepare
      assert.equal(summaries.length, sessionCount)
      assert.equal(summaries.find(({ sessionId }) => sessionId === "session-summaries-0")?.status, "paused")
      assert.ok(summaries.every((summary) => summary.subscriptions.length === 1 && summary.worktreeBinding))
      store.close()
      return prepared
    }

    assert.equal(preparedStatementsFor(20), preparedStatementsFor(2))
  })

  test("pending event counts seek past delivered events instead of scanning the PR stream", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-store-test-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    new StateStore(dbPath).close()
    const db = new DatabaseSync(dbPath)
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT COUNT(*) FROM pr_events WHERE repo = ? AND pr_number = ? AND seq > ?`,
      )
      .all("acme/repo", 1, 0) as Array<{ detail: string }>
    db.close()
    assert.match(plan.map(({ detail }) => detail).join("\n"), /repo=\? AND pr_number=\? AND seq>\?/)
  })
})

describe("migrate: legacy pr_watchers upgrade", () => {
  // A fresh database gets every watcher-lifecycle column from CREATE TABLE, so
  // the ADD COLUMN path only ever runs against databases created before those
  // columns existed — i.e. real installs, never the rest of this suite.
  const legacyDbPath = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-legacy-migrate-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE pr_watchers (
        repo TEXT NOT NULL,
        pr_number INTEGER NOT NULL,
        last_checked_at INTEGER,
        active_session_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (repo, pr_number)
      );
    `)
    const insert = legacy.prepare(
      `INSERT INTO pr_watchers (repo, pr_number, last_checked_at, active_session_count)
       VALUES (?, ?, ?, ?)`,
    )
    insert.run("acme/repo", 42, 1_000, 1) // still has a subscriber
    insert.run("acme/repo", 43, 1_000, 0) // no subscribers
    legacy.close()
    return dbPath
  }

  const columnsOf = (dbPath: string) => {
    const probe = new DatabaseSync(dbPath)
    const names = (probe.prepare(`PRAGMA table_info(pr_watchers)`).all() as Array<{
      name: string
    }>).map((column) => column.name)
    probe.close()
    return names
  }

  test("adds the watcher lifecycle columns and preserves existing rows", () => {
    const dbPath = legacyDbPath()
    assert.equal(columnsOf(dbPath).includes("state"), false, "precondition: legacy schema")

    const store = new StateStore(dbPath)
    store.close()

    const names = columnsOf(dbPath)
    for (const column of [
      "state",
      "idle_deadline_at",
      "terminal_at",
      "next_eligible_poll_at",
      "consecutive_failures",
      "last_failure_at",
      "last_failure_message",
      "rate_limit_reset_at",
    ]) {
      assert.ok(names.includes(column), `migrate must add ${column}`)
    }

    const probe = new DatabaseSync(dbPath)
    const rows = probe
      .prepare(
        `SELECT pr_number, state, consecutive_failures FROM pr_watchers ORDER BY pr_number`,
      )
      .all() as Array<{ pr_number: number; state: string; consecutive_failures: number }>
    probe.close()

    assert.deepEqual(
      rows.map((row) => ({ ...row })),
      [
        // A legacy watcher that still has a subscriber must resume, not sit
        // stopped forever — a stopped watcher is never returned by
        // pollingTargets, which would silently stop delivering for that PR.
        { pr_number: 42, state: "warming_up", consecutive_failures: 0 },
        { pr_number: 43, state: "stopped", consecutive_failures: 0 },
      ],
      "existing watcher rows survive the upgrade and take sensible states",
    )
  })

  test("is idempotent when the columns already exist", () => {
    const dbPath = legacyDbPath()
    new StateStore(dbPath).close()
    const first = columnsOf(dbPath)
    new StateStore(dbPath).close()
    assert.deepEqual(columnsOf(dbPath), first, "reopening must not re-add columns or throw")
  })
})

describe("migrate: session hosts", () => {
  test("backfills legacy hosts and preserves dormant sessions during pruning", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-host-migrate-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    const legacy = new DatabaseSync(dbPath)
    legacy.exec(`
      CREATE TABLE sessions (
        session_id TEXT PRIMARY KEY, client_id TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL,
        pr_number INTEGER, is_primary INTEGER NOT NULL, status TEXT NOT NULL, busy_state TEXT NOT NULL,
        last_delivered_event_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      INSERT INTO sessions VALUES
        ('legacy-opencode', 'lease-gone', 'acme/repo', 'feature/open', NULL, 1, 'active', 'idle', 0, 1, 1, 1),
        ('legacy-claude', 'claude:legacy-claude', 'acme/repo', 'feature/claude', NULL, 1, 'active', 'idle', 0, 1, 1, 1);
    `)
    legacy.close()

    const store = new StateStore(dbPath)
    assert.equal(store.getSession("legacy-opencode")?.host, "opencode")
    assert.equal(store.getSession("legacy-opencode")?.host_session_id, "legacy-opencode")
    assert.equal(store.getSession("legacy-claude")?.host, "claude")
    const batchId = store.createOrReplaceReminder("legacy-claude", null, "keep me", [], 0)

    const pruned = store.pruneClosedOrOrphanedSessions()
    assert.equal(pruned.sessions, 0)
    assert.equal(store.getSession("legacy-opencode")?.status, "active")
    assert.equal(store.getSession("legacy-claude")?.status, "active")
    assert.equal(store.getReminderBatchRecord(batchId, "legacy-claude")?.reminderText, "keep me")
    store.close()
  })

  test("preserves the complete Pi and OpenCode graph across the Codex schema migration", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-host-graph-migrate-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    const seeded = new StateStore(dbPath)
    const now = 2_000_000
    seeded.registerClient("pi-client", { pid: 101, projectRoot: "/repo/pi", sessionSource: "/tmp/pi.jsonl" }, now)
    seeded.registerClient("opencode-client", { pid: 202, projectRoot: "/repo/open", sessionSource: "opencode" }, now)
    seeded.registerSession({
      clientId: "pi-client", sessionId: "pi-session", host: "pi", hostSessionId: "/tmp/pi.jsonl",
      repo: "acme/repo", branch: "feature/pi", isPrimary: true, status: "active", busyState: "idle",
    }, now)
    seeded.registerSession({
      clientId: "opencode-client", sessionId: "opencode-session", host: "opencode", hostSessionId: "opencode-host",
      repo: "acme/repo", branch: "feature/open", isPrimary: true, status: "active", busyState: "idle",
    }, now)
    seeded.upsertWorktreeBinding({
      sessionId: "pi-session", root: "/repo/pi", gitDir: "/repo/.git/worktrees/pi",
      repo: "acme/repo", branch: "feature/pi", headSha: "pi-sha", state: "active",
    }, now)
    seeded.upsertWorktreeBinding({
      sessionId: "opencode-session", root: "/repo/open", gitDir: "/repo/.git/worktrees/open",
      repo: "acme/repo", branch: "feature/open", headSha: "open-sha", state: "active",
    }, now)
    const piSubscription = seeded.upsertSubscription({
      sessionId: "pi-session", repo: "acme/repo", prNumber: 7, source: "automatic",
    }, now)
    const opencodeSubscription = seeded.upsertSubscription({
      sessionId: "opencode-session", repo: "acme/repo", prNumber: 8, source: "manual",
      writePolicy: "user-authorized",
    }, now)
    seeded.reconcileSubscriptionPolicies("acme/repo", 7, "feature/pi", "jacob", "jacob", now)
    seeded.reconcileSubscriptionPolicies("acme/repo", 8, "feature/open", "reviewer", "jacob", now)
    seeded.recordAutomaticSubscriptionOptOut({
      sessionId: "pi-session", gitDir: "/repo/.git/worktrees/pi", repo: "acme/repo",
      branch: "feature/pi", prNumber: 9,
    }, now)
    const piSnapshot = snapshot()
    seeded.saveSnapshot("acme/repo", 7, piSnapshot)
    const opencodeSnapshot = snapshot()
    opencodeSnapshot.core.number = 8
    opencodeSnapshot.core.headRefName = "feature/open"
    seeded.saveSnapshot("acme/repo", 8, opencodeSnapshot)
    seeded.insertEvents("acme/repo", 7, [{
      dedupeKey: "pi:event", kind: "check.failed", priority: "high",
      summary: "Pi check failed", referenceLink: "https://example.test/pi", payload: { host: "pi" },
    }], now)
    seeded.insertEvents("acme/repo", 8, [{
      dedupeKey: "open:event", kind: "review.submitted", priority: "medium",
      summary: "OpenCode review", referenceLink: "https://example.test/open", payload: { host: "opencode" },
    }], now)
    const piBatch = seeded.createOrReplaceReminder(
      "pi-session", piSubscription.subscriptionId, "Pi reminder", [], 1, now,
    )
    const opencodeBatch = seeded.createOrReplaceReminder(
      "opencode-session", opencodeSubscription.subscriptionId, "OpenCode reminder", [], 2, now,
    )
    assert.equal(seeded.ackReminder({
      batchId: opencodeBatch, sessionId: "opencode-session", state: "handed_off",
    }, now), true)
    // Legacy rows represented a pause as `status = 'paused'`; the migration must keep it.
    seeded.updateSessionState({ sessionId: "opencode-session", status: "paused" }, now)
    seeded.close()

    const rows = (db: DatabaseSync, sql: string) =>
      (db.prepare(sql).all() as Array<Record<string, unknown>>).map((row) => ({ ...row }))
    const captureGraph = (db: DatabaseSync) => ({
      clients: rows(db, "SELECT * FROM client_leases ORDER BY client_id"),
      sessions: rows(db, "SELECT * FROM sessions ORDER BY session_id"),
      bindings: rows(db, "SELECT * FROM worktree_bindings ORDER BY session_id"),
      subscriptions: rows(db, "SELECT * FROM session_subscriptions ORDER BY subscription_id"),
      optOuts: rows(db, "SELECT * FROM automatic_subscription_opt_outs ORDER BY session_id, pr_number"),
      batches: rows(db, `SELECT batch_id, session_id, subscription_id, reminder_text, events_json, state,
        max_event_seq, handoff_id, handoff_size, canceled_at, created_at, updated_at
        FROM reminder_batches ORDER BY batch_id`),
      branchWatchers: rows(db, "SELECT * FROM branch_watchers ORDER BY repo, branch"),
      prWatchers: rows(db, "SELECT * FROM pr_watchers ORDER BY repo, pr_number"),
      snapshots: rows(db, "SELECT * FROM pr_snapshots ORDER BY repo, pr_number"),
      events: rows(db, "SELECT * FROM pr_events ORDER BY seq"),
    })

    const legacy = new DatabaseSync(dbPath)
    legacy.function("premind_expected_storage_epoch", () => 1)
    legacy.exec("PRAGMA foreign_keys = OFF")
    legacy.exec("BEGIN IMMEDIATE")
    legacy.exec(`
      CREATE TABLE sessions_before_codex (
        session_id TEXT PRIMARY KEY,
        host TEXT NOT NULL DEFAULT 'opencode' CHECK(host IN ('opencode', 'pi', 'claude')),
        host_session_id TEXT NOT NULL, client_id TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL,
        pr_number INTEGER, is_primary INTEGER NOT NULL, status TEXT NOT NULL, busy_state TEXT NOT NULL,
        last_delivered_event_seq INTEGER NOT NULL DEFAULT 0, last_activity_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, UNIQUE(host, host_session_id)
      );
      INSERT INTO sessions_before_codex SELECT * FROM sessions;
      DROP TABLE sessions;
      ALTER TABLE sessions_before_codex RENAME TO sessions;
      CREATE TABLE reminder_batches_before_codex (
        batch_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, subscription_id TEXT UNIQUE,
        reminder_text TEXT NOT NULL, events_json TEXT NOT NULL, state TEXT NOT NULL, max_event_seq INTEGER,
        handoff_id TEXT, handoff_size INTEGER, canceled_at INTEGER, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY(session_id) REFERENCES sessions(session_id) ON DELETE CASCADE,
        FOREIGN KEY(subscription_id) REFERENCES session_subscriptions(subscription_id) ON DELETE CASCADE
      );
      INSERT INTO reminder_batches_before_codex
        SELECT batch_id, session_id, subscription_id, reminder_text, events_json, state, max_event_seq,
               handoff_id, handoff_size, canceled_at, created_at, updated_at
        FROM reminder_batches;
      DROP TABLE reminder_batches;
      ALTER TABLE reminder_batches_before_codex RENAME TO reminder_batches;
      COMMIT;
    `)
    legacy.exec("PRAGMA foreign_keys = ON")
    legacy.exec("UPDATE pr_watchers SET state = 'warming_up' WHERE active_session_count > 0")
    const before = captureGraph(legacy)
    legacy.close()

    const migrated = new StateStore(dbPath)
    const probe = new DatabaseSync(dbPath)
    assert.deepEqual(captureGraph(probe), before)
    assert.deepEqual(rows(probe, "PRAGMA foreign_key_check"), [])
    assert.deepEqual(
      rows(probe, "SELECT batch_id, lease_expires_at FROM reminder_batches ORDER BY batch_id"),
      [{ batch_id: opencodeBatch, lease_expires_at: null }, { batch_id: piBatch, lease_expires_at: null }].sort(
        (left, right) => left.batch_id.localeCompare(right.batch_id),
      ),
    )
    const sessionSql = probe.prepare(
      "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sessions'",
    ).get() as { sql: string }
    assert.match(sessionSql.sql, /'codex'/)
    probe.close()

    migrated.registerClient("codex-client", { pid: 303, projectRoot: "/repo/codex" }, now + 1)
    migrated.registerSession({
      clientId: "codex-client", sessionId: "codex-session", host: "codex", hostSessionId: "codex-host",
      repo: "acme/repo", branch: "feature/codex", isPrimary: true, status: "dormant", busyState: "idle",
    }, now + 1)
    migrated.close()

    const reopened = new StateStore(dbPath)
    assert.equal(reopened.getSession("pi-session")?.host, "pi")
    assert.equal(reopened.getSession("opencode-session")?.status, "paused")
    assert.equal(reopened.getSession("codex-session")?.host, "codex")
    assert.equal(reopened.getWorktreeBinding("pi-session")?.headSha, "pi-sha")
    assert.equal(reopened.getSubscriptionById(opencodeSubscription.subscriptionId)?.writePolicy, "user-authorized")
    assert.equal(reopened.getReminderBatchRecord(piBatch, "pi-session")?.reminderText, "Pi reminder")
    assert.equal(reopened.getReminderBatchRecord(opencodeBatch, "opencode-session")?.state, "handed_off")
    reopened.close()
  })

describe("subscription authorization", () => {
  for (const [writePolicy, authorizationMode] of [
    ["observe-only", "explicit-observe"],
    ["user-authorized", "explicit-user-authorized"],
  ] as const) {
    test(`preserves manual ${authorizationMode} when resubscribing with omitted policy`, () => {
      const store = createStore()
      try {
        store.registerClient("manual-client", { pid: 1, projectRoot: "/tmp/project" })
        store.registerSession({
          clientId: "manual-client", sessionId: "manual-session", repo: "acme/repo",
          branch: "feature/manual", isPrimary: true, status: "active", busyState: "idle",
        })
        store.upsertWorktreeBinding({
          sessionId: "manual-session", root: "/tmp/manual", gitDir: "/tmp/.git/worktrees/manual",
          repo: "acme/repo", branch: "feature/manual", headSha: "head", state: "watching",
        })
        const original = store.upsertSubscription({
          sessionId: "manual-session", repo: "acme/repo", prNumber: 7, source: "manual", writePolicy,
        })
        const resubscribed = store.upsertSubscription({
          sessionId: "manual-session", repo: "acme/repo", prNumber: 7, source: "manual",
        })
        assert.equal(resubscribed.subscriptionId, original.subscriptionId)
        assert.deepEqual([resubscribed.authorizationMode, resubscribed.writePolicy], [authorizationMode, writePolicy])
        store.reconcileSubscriptionPolicies("acme/repo", 7, "feature/manual", "octocat", "octocat")
        const verified = store.getSubscriptionById(original.subscriptionId)!
        assert.deepEqual([verified.authorizationMode, verified.writePolicy], [authorizationMode, writePolicy])
      } finally {
        store.close()
      }
    })
  }

  test("keeps explicit authority while omitted policies await verification", () => {
    const store = createStore()
    store.registerClient("policy-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "policy-client", sessionId: "policy-session", repo: "acme/repo",
      branch: "feature/policy", isPrimary: true, status: "active", busyState: "idle",
    })
    const automatic = store.upsertSubscription({
      sessionId: "policy-session", repo: "acme/repo", prNumber: 7, source: "automatic",
    })
    assert.deepEqual([automatic.authorizationMode, automatic.writePolicy], ["infer-owner", "owned-active"])
    const manual = store.upsertSubscription({
      sessionId: "policy-session", repo: "acme/repo", prNumber: 8, source: "manual",
    })
    assert.deepEqual([manual.authorizationMode, manual.writePolicy], ["infer-owner", "observe-only"])
    const authorized = store.upsertSubscription({
      sessionId: "policy-session", repo: "acme/repo", prNumber: 8, source: "manual", writePolicy: "user-authorized",
    })
    assert.deepEqual([authorized.authorizationMode, authorized.writePolicy], ["explicit-user-authorized", "user-authorized"])
    const rediscovered = store.upsertSubscription({
      sessionId: "policy-session", repo: "acme/repo", prNumber: 8, source: "automatic",
    })
    assert.equal(rediscovered.source, "manual")
    assert.deepEqual([rediscovered.authorizationMode, rediscovered.writePolicy], ["explicit-user-authorized", "user-authorized"])
    const current = snapshot()
    current.core.number = 8
    current.core.headRefName = "feature/policy"
    current.checks = [{ name: "lint", state: "FAILURE" }]
    store.saveSnapshot("acme/repo", 8, current)
    store.insertEvents("acme/repo", 8, [{
      dedupeKey: "policy-lint", kind: "check.failed", priority: "high",
      summary: "Check failed: lint", payload: { name: "lint", headSha: "sha-7" },
    }])
    const batch = store.buildReminderBatchForSubscription(authorized.subscriptionId)
    assert.ok(batch)
    assert.match(batch.reminderText, /User-authorized tracking/)
    assert.match(batch.reminderText, /target worktree is not active/)
    assert.doesNotMatch(batch.reminderText, /Action required for this authorized PR/)
    store.close()
  })

  test("resets inferred authority without changing explicit authorization or losing pending reminders", () => {
    const store = createStore()
    store.registerClient("reset-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "reset-client", sessionId: "reset-session", repo: "acme/repo",
      branch: "feature/reset", isPrimary: true, status: "active", busyState: "idle",
    })
    store.upsertWorktreeBinding({
      sessionId: "reset-session", root: "/tmp/reset", gitDir: "/tmp/.git/worktrees/reset",
      repo: "acme/repo", branch: "feature/reset", headSha: "head", state: "watching",
    })
    const inferred = store.upsertSubscription({
      sessionId: "reset-session", repo: "acme/repo", prNumber: 7, source: "manual",
    })
    store.reconcileSubscriptionPolicies("acme/repo", 7, "feature/reset", "octocat", "octocat")
    const current = snapshot()
    current.core.headRefName = "feature/reset"
    current.checks = [{ name: "lint", state: "FAILURE" }]
    store.saveSnapshot("acme/repo", 7, current)
    store.insertEvents("acme/repo", 7, [{
      dedupeKey: "reset-lint", kind: "check.failed", priority: "high",
      summary: "Check failed: lint", payload: { name: "lint", headSha: current.core.headRefOid },
    }])
    const initial = store.buildReminderBatchForSubscription(inferred.subscriptionId)
    assert.match(initial?.reminderText ?? "", /Owned-active tracking/)
    const explicit = store.upsertSubscription({
      sessionId: "reset-session", repo: "acme/repo", prNumber: 8, source: "manual", writePolicy: "user-authorized",
    })
    assert.equal(store.resetInferredSubscriptionPolicies(), 1)
    assert.equal(store.getSubscriptionById(inferred.subscriptionId)?.writePolicy, "observe-only")
    assert.match(store.getPendingReminder("reset-session")?.reminderText ?? "", /observation-only/)
    assert.equal(store.getSubscriptionById(explicit.subscriptionId)?.writePolicy, "user-authorized")
    store.close()
  })

  test("immediately resets inferred authority when the active checkout changes", () => {
    const store = createStore()
    store.registerClient("checkout-client", { pid: 1, projectRoot: "/tmp/project" })
    store.registerSession({
      clientId: "checkout-client", sessionId: "checkout-session", repo: "acme/repo",
      branch: "feature/one", isPrimary: true, status: "active", busyState: "idle",
    })
    store.upsertWorktreeBinding({
      sessionId: "checkout-session", root: "/tmp/one", gitDir: "/tmp/.git/worktrees/one",
      repo: "acme/repo", branch: "feature/one", headSha: "one", state: "watching",
    })
    const subscription = store.upsertSubscription({
      sessionId: "checkout-session", repo: "acme/repo", prNumber: 7, source: "manual",
    })
    store.reconcileSubscriptionPolicies("acme/repo", 7, "feature/one", "octocat", "octocat")
    assert.equal(store.getSubscriptionById(subscription.subscriptionId)?.writePolicy, "owned-active")
    store.activateWorktree({
      sessionId: "checkout-session", root: "/tmp/two", gitDir: "/tmp/.git/worktrees/two",
      repo: "acme/repo", branch: "feature/two", headSha: "two", state: "waiting_for_pr",
    })
    assert.equal(store.getSubscriptionById(subscription.subscriptionId)?.writePolicy, "observe-only")
    store.close()
  })
})
})

describe("session daemon leases", () => {
  test("expires tokens immediately and preserves monotonic generations", () => {
    const store = createStore()
    const now = 1_000
    try {
      const first = store.claimSessionLease(
        {
          sessionId: "session-1",
          ownerInstanceId: "daemon-a",
          clientIncarnationNonce: "client-a-1",
        },
        now,
      )
      assert.equal(first.generation, 1)
      assert.equal(
        store.validateSessionLease(
          first,
          now + PREMIND_CLIENT_LEASE_TTL_MS - 1,
        ),
        true,
      )
      assert.equal(
        store.renewSessionLease(
          first,
          now + PREMIND_CLIENT_LEASE_TTL_MS,
        ),
        false,
        "an expired token cannot renew in place",
      )

      const second = store.claimSessionLease(
        {
          sessionId: "session-1",
          ownerInstanceId: "daemon-b",
          clientIncarnationNonce: "client-b-1",
        },
        now + PREMIND_CLIENT_LEASE_TTL_MS,
      )
      assert.equal(second.generation, 2)
      assert.equal(store.validateSessionLease(first, second.claimedAt), false)
      assert.equal(store.releaseSessionLease(second, second.claimedAt + 1), true)

      const third = store.claimSessionLease(
        {
          sessionId: "session-1",
          ownerInstanceId: "daemon-a",
          clientIncarnationNonce: "client-a-2",
        },
        second.claimedAt + 2,
      )
      assert.equal(third.generation, 3)
      assert.equal(store.validateSessionLease(first, third.claimedAt), false)
    } finally {
      store.close()
    }
  })

  test("fences an ABA owner after two explicit transfers", () => {
    const store = createStore()
    try {
      const first = store.claimSessionLease({
        sessionId: "session-1",
        ownerInstanceId: "daemon-a",
        clientIncarnationNonce: "client-a-1",
      })
      const second = store.transferSessionLease(first, {
        ownerInstanceId: "daemon-b",
        clientIncarnationNonce: "client-b-1",
      })
      const third = store.transferSessionLease(second, {
        ownerInstanceId: "daemon-a",
        clientIncarnationNonce: "client-a-2",
      })

      assert.deepEqual(
        [first.generation, second.generation, third.generation],
        [1, 2, 3],
      )
      assert.equal(store.validateSessionLease(first), false)
      assert.equal(store.validateSessionLease(second), false)
      assert.equal(store.validateSessionLease(third), true)
      let staleWriteRan = false
      assert.throws(
        () => store.withSessionLease(first, () => { staleWriteRan = true }),
        /SESSION_MOVED/,
      )
      assert.equal(staleWriteRan, false)
      assert.equal(store.withSessionLease(third, () => 42), 42)
    } finally {
      store.close()
    }
  })

  test("allows only one concurrent claimant", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-lease-race-"))
    const dbPath = path.join(dir, "premind.db")
    tempPaths.push(dir)
    const firstStore = new StateStore(dbPath)
    const secondStore = new StateStore(dbPath)
    try {
      const winner = firstStore.claimSessionLease({
        sessionId: "session-1",
        ownerInstanceId: "daemon-a",
        clientIncarnationNonce: "client-a-1",
      })
      assert.throws(
        () =>
          secondStore.claimSessionLease({
            sessionId: "session-1",
            ownerInstanceId: "daemon-b",
            clientIncarnationNonce: "client-b-1",
          }),
        /SESSION_BUSY/,
      )
      assert.equal(secondStore.validateSessionLease(winner), true)
    } finally {
      secondStore.close()
      firstStore.close()
    }
  })

  test("fences previous daemon leases during restart recovery", () => {
    const store = createStore()
    try {
      const previous = store.claimSessionLease({
        sessionId: "session-1",
        ownerInstanceId: "daemon-a",
        clientIncarnationNonce: "client-a-1",
      }, 1_000)

      store.recoverFromRestart(1_001)
      assert.equal(store.validateSessionLease(previous, 1_001), false)

      const replacement = store.claimSessionLease({
        sessionId: "session-1",
        ownerInstanceId: "daemon-b",
        clientIncarnationNonce: "client-b-1",
      }, 1_001)
      assert.equal(replacement.generation, 2)
    } finally {
      store.close()
    }
  })
})

describe("daemon and coordinator fencing", () => {
  test("fences stale incarnations and coordinator generations", () => {
    const store = createStore()
    try {
      const daemonA = store.claimDaemonInstanceLease({
        instanceId: "daemon-a",
        incarnationNonce: "daemon-a-1",
        storageEpoch: 1,
      }, 1_000)
      assert.equal(daemonA.generation, 1)
      assert.equal(store.getStorageEpoch(), 1)
      const coordinatorA = store.claimCoordinatorLease(daemonA, 1_001)
      assert.equal(coordinatorA.generation, 1)

      const daemonB = store.claimDaemonInstanceLease({
        instanceId: "daemon-b",
        incarnationNonce: "daemon-b-1",
      }, 1_002)
      assert.equal(daemonB.generation, 2)
      assert.throws(() => store.claimCoordinatorLease(daemonB, 1_003), /COORDINATOR_BUSY/)
      const coordinatorB = store.transferCoordinatorLease(coordinatorA, daemonB, 1_004)
      assert.equal(coordinatorB.generation, 2)

      let staleCommitRan = false
      assert.throws(
        () => store.withCoordinatorLease(coordinatorA, () => { staleCommitRan = true }, 1_005),
        /COORDINATOR_MOVED/,
      )
      assert.equal(staleCommitRan, false)
      assert.equal(store.withCoordinatorLease(coordinatorB, () => 42, 1_005), 42)

      const reincarnatedA = store.claimDaemonInstanceLease({
        instanceId: "daemon-a",
        incarnationNonce: "daemon-a-2",
      }, 1_006)
      assert.equal(reincarnatedA.generation, 3)
      assert.equal(store.validateDaemonInstanceLease(daemonA, 1_006), false)
      assert.throws(
        () => store.claimDaemonInstanceLease({
          instanceId: "daemon-c",
          incarnationNonce: "daemon-c-1",
          storageEpoch: 2,
        }, 1_007),
        /STORAGE_EPOCH_MOVED/,
      )
    } finally {
      store.close()
    }
  })

  test("renews both leases while the daemon keeps up", () => {
    const store = createStore()
    try {
      const daemon = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-1" }, 1_000)
      const coordinator = store.claimCoordinatorLease(daemon, 1_000)
      const renewal = store.renewAuthority(daemon, coordinator, 11_000)
      assert.equal(renewal.outcome, "renewed")
      assert.equal(renewal.daemon.generation, daemon.generation)
      assert.equal(renewal.coordinator.generation, coordinator.generation)
      assert.ok(renewal.daemon.expiresAt > daemon.expiresAt)
    } finally {
      store.close()
    }
  })

  test("reclaims expired leases after a stall when nobody else holds them", () => {
    const store = createStore()
    try {
      const daemon = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-1" }, 1_000)
      const coordinator = store.claimCoordinatorLease(daemon, 1_000)
      const wake = coordinator.expiresAt + 60_000
      // Another daemon's startup prune may already have deleted the expired row.
      assert.equal(store.pruneExpiredDaemonInstanceLeases(wake), 1)

      const renewal = store.renewAuthority(daemon, coordinator, wake)
      assert.equal(renewal.outcome, "reclaimed")
      assert.equal(renewal.daemon.instanceId, "daemon-a")
      assert.ok(renewal.daemon.generation > daemon.generation)
      assert.ok(renewal.coordinator.generation > coordinator.generation)
      assert.equal(store.validateDaemonInstanceLease(renewal.daemon, wake), true)
      assert.equal(store.withCoordinatorLease(renewal.coordinator, () => 42, wake), 42)
      // The old tokens stay fenced.
      assert.equal(store.validateDaemonInstanceLease(daemon, wake), false)
      assert.throws(() => store.withCoordinatorLease(coordinator, () => {}, wake), /COORDINATOR_MOVED/)
    } finally {
      store.close()
    }
  })

  test("reclaims a coordinator lease that outlived the daemon lease by a moment", () => {
    const store = createStore()
    try {
      const daemon = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-1" }, 1_000)
      const coordinator = store.claimCoordinatorLease(daemon, 1_005)
      const now = daemon.expiresAt + 1
      assert.ok(coordinator.expiresAt > now)

      const renewal = store.renewAuthority(daemon, coordinator, now)
      assert.equal(renewal.outcome, "reclaimed")
      assert.equal(store.withCoordinatorLease(renewal.coordinator, () => 42, now), 42)
    } finally {
      store.close()
    }
  })

  test("reports a lost authority when another daemon took the coordinator", () => {
    const store = createStore()
    try {
      const daemonA = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-1" }, 1_000)
      const coordinatorA = store.claimCoordinatorLease(daemonA, 1_000)
      const wake = coordinatorA.expiresAt + 5_000
      const daemonB = store.claimDaemonInstanceLease({ instanceId: "daemon-b", incarnationNonce: "daemon-b-1" }, wake - 1)
      const coordinatorB = store.claimCoordinatorLease(daemonB, wake - 1)

      const renewal = store.renewAuthority(daemonA, coordinatorA, wake)
      assert.equal(renewal.outcome, "lost")
      if (renewal.outcome !== "lost") return
      assert.match(renewal.reason, /COORDINATOR_BUSY: daemon-b/)
      // The failed reclaim rolled back: daemon A did not bump the generation counter or take the lease.
      assert.equal(store.withCoordinatorLease(coordinatorB, () => 42, wake), 42)
      assert.equal(store.validateDaemonInstanceLease(daemonA, wake), false)
    } finally {
      store.close()
    }
  })

  test("reports a lost authority when a different incarnation holds the daemon lease", () => {
    const store = createStore()
    try {
      const daemon = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-1" }, 1_000)
      const coordinator = store.claimCoordinatorLease(daemon, 1_000)
      const wake = coordinator.expiresAt + 5_000
      const reincarnated = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-2" }, wake - 1)

      const renewal = store.renewAuthority(daemon, coordinator, wake)
      assert.equal(renewal.outcome, "lost")
      if (renewal.outcome !== "lost") return
      assert.match(renewal.reason, /DAEMON_MOVED/)
      assert.equal(store.validateDaemonInstanceLease(reincarnated, wake), true)
    } finally {
      store.close()
    }
  })

  test("reports a lost authority when the storage epoch moved", () => {
    const store = createStore()
    try {
      const daemon = store.claimDaemonInstanceLease({ instanceId: "daemon-a", incarnationNonce: "daemon-a-1" }, 1_000)
      const coordinator = store.claimCoordinatorLease(daemon, 1_000)
      const stale = { ...daemon, storageEpoch: daemon.storageEpoch + 1 }
      const renewal = store.renewAuthority(stale, { ...coordinator, storageEpoch: stale.storageEpoch }, coordinator.expiresAt + 1)
      assert.equal(renewal.outcome, "lost")
      if (renewal.outcome !== "lost") return
      assert.match(renewal.reason, /STORAGE_EPOCH_MOVED/)
    } finally {
      store.close()
    }
  })

  test("prunes expired daemon instance leases without disturbing live ones", () => {
    const store = createStore()
    try {
      const exited = store.claimDaemonInstanceLease({
        instanceId: "daemon-a",
        incarnationNonce: "daemon-a-1",
      }, 1_000)
      const live = store.claimDaemonInstanceLease({
        instanceId: "daemon-b",
        incarnationNonce: "daemon-b-1",
      }, exited.expiresAt - 1)

      assert.equal(store.pruneExpiredDaemonInstanceLeases(exited.expiresAt), 1)
      assert.equal(store.pruneExpiredDaemonInstanceLeases(exited.expiresAt), 0)
      assert.equal(store.validateDaemonInstanceLease(live, exited.expiresAt), true)
      // Generations come from a counter, so a pruned row's generation is never reissued.
      const restarted = store.claimDaemonInstanceLease({
        instanceId: "daemon-a",
        incarnationNonce: "daemon-a-2",
      }, exited.expiresAt)
      assert.equal(restarted.generation, 3)
    } finally {
      store.close()
    }
  })

  test("transfers expired handoff execution without changing its stable id", () => {
    const store = createStore()
    try {
      const first = store.claimHandoffExecution(
        "00000000-0000-4000-8000-000000000010",
        "session-1",
        { ownerInstanceId: "daemon-a", sessionGeneration: 1 },
        1_000,
      )
      assert.equal(first.executionGeneration, 1)
      assert.throws(
        () => store.claimHandoffExecution(
          first.handoffId,
          first.sessionId,
          { ownerInstanceId: "daemon-b", sessionGeneration: 2 },
          first.expiresAt - 1,
        ),
        /HANDOFF_BUSY/,
      )
      const moved = store.claimHandoffExecution(
        first.handoffId,
        first.sessionId,
        { ownerInstanceId: "daemon-b", sessionGeneration: 2 },
        first.expiresAt,
      )
      assert.equal(moved.handoffId, first.handoffId)
      assert.equal(moved.executionGeneration, 2)
      assert.equal(store.validateHandoffExecution(first, first.expiresAt), false)
      assert.equal(store.validateHandoffExecution(moved, first.expiresAt), true)
    } finally {
      store.close()
    }
  })

  test("fences every stale connection write after a storage epoch raise", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-epoch-test-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    const staleStore = new StateStore(dbPath)
    const migrationConnection = new DatabaseSync(dbPath)
    try {
      migrationConnection.exec(
        `UPDATE storage_metadata SET storage_epoch = 2 WHERE singleton = 1`,
      )
      assert.throws(
        () => staleStore.registerClient("stale-client", { pid: 1, projectRoot: "/repo" }),
        /STORAGE_EPOCH_MOVED/,
      )
    } finally {
      migrationConnection.close()
      staleStore.close()
    }

    const currentStore = new StateStore(dbPath)
    try {
      currentStore.registerClient("current-client", { pid: 2, projectRoot: "/repo" })
      assert.equal(currentStore.hasActiveClient("current-client"), true)
    } finally {
      currentStore.close()
    }
  })

  test("reloads only unexpired durable legacy proxy mappings", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "premind-proxy-map-test-"))
    tempPaths.push(dir)
    const dbPath = path.join(dir, "premind.db")
    const store = new StateStore(dbPath)
    const lease = store.claimSessionLease({
      sessionId: "legacy-session",
      ownerInstanceId: "daemon-a",
      clientIncarnationNonce: "proxy-1",
    }, 1_000)
    store.saveLegacyProxyLease({
      clientId: "legacy-client",
      proxyIncarnationNonce: "proxy-1",
      lease,
    })
    store.close()

    const reopened = new StateStore(dbPath)
    try {
      assert.deepEqual(reopened.getLegacyProxyLease("legacy-session", 1_001), {
        clientId: "legacy-client",
        proxyIncarnationNonce: "proxy-1",
        lease,
      })
      assert.equal(reopened.listLegacyProxyLeases("legacy-client", 1_001).length, 1)
      assert.equal(reopened.getLegacyProxyLease("legacy-session", lease.expiresAt), null)
      assert.equal(reopened.pruneExpiredLegacyProxyLeases(lease.expiresAt), 1)
    } finally {
      reopened.close()
    }
  })
})


describe("session detach and deletion", () => {
  test("detach preserves state while explicit deletion starts retention", () => {
    const store = createStore()
    const now = 1_000
    try {
      store.registerClient(
        "client-1",
        { pid: 1, projectRoot: "/tmp/project" },
        now,
      )
      store.registerSession(
        {
          clientId: "client-1",
          sessionId: "session-1",
          repo: "acme/repo",
          branch: "feature/x",
          isPrimary: true,
          status: "active",
          busyState: "idle",
        },
        now,
      )

      store.unregisterSession("session-1", now + 1)
      assert.equal(store.getSession("session-1")?.status, "detached")

      assert.equal(store.deleteSession("session-1", now + 2), true)
      assert.equal(store.getSession("session-1")?.status, "closed")
      store.pruneClosedSessions(
        PREMIND_CLOSED_SESSION_RETENTION_MS,
        now + 2 + PREMIND_CLOSED_SESSION_RETENTION_MS + 1,
      )
      assert.equal(store.getSession("session-1"), undefined)
    } finally {
      store.close()
    }
  })
})

describe("idle session retention", () => {
  test("closes long-idle detached and dormant sessions for retention", () => {
    const store = createStore()
    const start = 1_000
    const now = start + PREMIND_IDLE_SESSION_RETENTION_MS + 1
    try {
      store.registerClient("client-1", { pid: 1, projectRoot: "/tmp/project" }, start)
      const register = (sessionId: string, at: number) =>
        store.registerSession({
          clientId: "client-1",
          sessionId,
          repo: "acme/repo",
          branch: "feature/x",
          isPrimary: true,
          status: "active",
          busyState: "idle",
        }, at)
      register("dormant-old", start)
      register("detached-old", start)
      register("detached-recent", now - 1)
      register("active-old", start)
      store.releaseSessionOwner("dormant-old", start)
      store.unregisterSession("detached-old", start)
      store.unregisterSession("detached-recent", now - 1)
      store.upsertSubscription({ sessionId: "dormant-old", repo: "acme/repo", prNumber: 7, source: "manual" })

      assert.equal(store.closeIdleSessions(now), 2)
      assert.deepEqual(
        ["dormant-old", "detached-old", "detached-recent", "active-old"]
          .map((sessionId) => store.getSession(sessionId)?.status),
        ["closed", "closed", "detached", "active"],
      )

      // The closed-session prune then deletes the row and its subscriptions.
      store.pruneClosedSessions(
        PREMIND_CLOSED_SESSION_RETENTION_MS,
        now + PREMIND_CLOSED_SESSION_RETENTION_MS + 1,
      )
      assert.equal(store.getSession("dormant-old"), undefined)
      assert.deepEqual(store.listSessionSubscriptions("dormant-old"), [])

      // A host that resumes the session later attaches it again as a new session.
      const resumed = store.ensureSessionControl({
        clientId: "client-1",
        sessionId: "dormant-old",
        repo: "acme/repo",
        branch: "feature/x",
        isPrimary: true,
        busyState: "idle",
        paused: false,
      })
      assert.deepEqual(resumed, { created: true, superseded: 0 })
      assert.equal(store.getSession("dormant-old")?.status, "active")
    } finally {
      store.close()
    }
  })
})
