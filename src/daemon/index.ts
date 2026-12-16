import { randomUUID } from "node:crypto"
import fs from "node:fs"
import {
  PREMIND_CLOSED_SESSION_RETENTION_MS,
  PREMIND_COMPATIBILITY_LOCK_PATH,
  PREMIND_COMPATIBILITY_MARKER_PATH,
  PREMIND_DAEMON_LEASE_TTL_MS,
  PREMIND_DAEMON_LOG_PATH,
  PREMIND_DB_PATH,
  PREMIND_LEGACY_DB_PATH,
  PREMIND_SOCKET_PATH,
  PREMIND_STATE_DIR,
  PREMIND_IDLE_SHUTDOWN_GRACE_MS,
  PREMIND_REMINDER_HANDOFF_STALE_MS,
  PREMIND_SESSION_STALE_MS,
} from "../shared/constants.ts"
import path from "node:path"
import {
  acquireDaemonLock,
  DAEMON_START_LOCK_TOKEN_ENV,
  holdsDaemonLock,
  isSocketReachable,
  refreshDaemonLock,
  releaseDaemonLock,
  type DaemonLock,
} from "../shared/daemon-startup.ts"
import {
  instanceSocketPath,
  pruneUnreachableInstances,
  removeInstanceDescriptor,
  instanceRuntimeBaseDir,
  resolveInstanceRuntimeDir,
  writeInstanceDescriptor,
} from "../shared/protocol/instance-registry.ts"
import { reconcileCompatibilityMarker } from "../shared/protocol/compatibility-marker-reconciler.ts"
import { LegacyV1GuardServer } from "../shared/protocol/legacy-v1-guard-server.ts"
import { LegacyV1ProxyRouter } from "../shared/protocol/legacy-v1-proxy.ts"
import { bridgeLegacyStorage } from "../shared/protocol/storage-bridge.ts"
import { PREMIND_VERSION } from "../shared/version.ts"
import { StateStore } from "./persistence/store.ts"
import { createLogger } from "./logging/logger.ts"
import { IpcServer } from "./ipc/server.ts"
import { GitHubClient } from "./github/client.ts"
import { GITHUB_API_URL_ENV } from "./github/http.ts"
import { BranchDiscoveryWatcher } from "./watchers/branch-discovery.ts"
import { PullRequestWatcher } from "./watchers/pr-watcher.ts"
import { AdaptiveSchedule } from "./watchers/adaptive-schedule.ts"
import { PollScheduler } from "./watchers/poll-scheduler.ts"
import { createDisableGatedTick } from "./watchers/disable-gate.ts"
import { DetailFileWriter } from "./reminders/detail-files.ts"
import { DaemonLifecycleRuntime } from "./lifecycle/daemon-lifecycle-runtime.ts"

const logger = createLogger("daemon")

// Undoes startup side effects if main() fails before the lifecycle owns them.
// Without this a failed start keeps its leases until they expire and blocks
// the next daemon with COORDINATOR_BUSY.
let abortStartup: (() => Promise<void>) | undefined

const STALENESS_SWEEP_INTERVAL_MS = 5 * 60 * 1000
// How often a running daemon confirms it still owns the daemon lock and
// refreshes it, which keeps a congested daemon's lock from being reclaimed.
const DAEMON_LOCK_CHECK_INTERVAL_MS = 15 * 1000

async function main() {
  logger.info("daemon starting", { pid: process.pid, logFile: PREMIND_DAEMON_LOG_PATH })
  // Claim the daemon lock before any startup work, so a daemon that loses the
  // race exits immediately instead of competing for the database and socket.
  const lock = await acquireDaemonLock()
  if (!lock) {
    logger.info("daemon startup skipped; another daemon holds the daemon lock")
    return
  }
  try {
    await startDaemon(lock)
  } catch (error) {
    releaseDaemonLock(lock)
    throw error
  }
}

async function startDaemon(lock: DaemonLock) {
  // A daemon from before the daemon lock existed may still own the socket.
  if (await isSocketReachable()) {
    logger.info("daemon startup skipped; another process owns the socket")
    releaseDaemonLock(lock)
    return
  }
  const compatibility = reconcileCompatibilityMarker({
    markerPath: PREMIND_COMPATIBILITY_MARKER_PATH,
    lockPath: PREMIND_COMPATIBILITY_LOCK_PATH,
    dbPath: fs.existsSync(PREMIND_DB_PATH) ? PREMIND_DB_PATH : PREMIND_LEGACY_DB_PATH,
    currentVersion: PREMIND_VERSION,
    candidate: {
      markerFormat: 1,
      highestDaemonVersion: PREMIND_VERSION,
      minimumDaemonVersion: "0.0.0",
      serviceSupportFloor: "0.0.0",
      serviceSupportNotBefore: Number.MAX_SAFE_INTEGER,
      storageEpoch: 1,
      generation: 0,
    },
  })
  let runtime: { server: IpcServer; guard: LegacyV1GuardServer } | undefined
  // Each instance owns a unique, owner-only socket; the historical socket stays
  // the stable bootstrap entry point that advertises it.
  const runtimeDir = resolveInstanceRuntimeDir(
    instanceRuntimeBaseDir(path.dirname(PREMIND_SOCKET_PATH)),
  )
  let instanceSocket = ""
  await bridgeLegacyStorage({
    stateDir: PREMIND_STATE_DIR,
    legacyDbPath: PREMIND_LEGACY_DB_PATH,
    modernDbPath: PREMIND_DB_PATH,
    historicalSocketPath: PREMIND_SOCKET_PATH,
    compatibilityLockPath: PREMIND_COMPATIBILITY_LOCK_PATH,
    inheritedStartLockToken: process.env[DAEMON_START_LOCK_TOKEN_ENV],
    bindGuard: async () => {
      const store = new StateStore(PREMIND_DB_PATH)
      const databaseStorageEpoch = store.getStorageEpoch()
      if (databaseStorageEpoch !== compatibility.storageEpoch) {
        store.close()
        throw new Error(
          `STORAGE_EPOCH_MISMATCH: marker=${compatibility.storageEpoch} database=${databaseStorageEpoch}`,
        )
      }
      const server = new IpcServer(store)
      const proxy = new LegacyV1ProxyRouter(
        store,
        server.daemonInstanceId,
        (request) => server.handleRequest(request),
      )
      // Current clients bootstrap on the historical socket and are pointed at
      // the modern socket; historical v1 clients stay on the frozen proxy.
      instanceSocket = instanceSocketPath(runtimeDir, server.daemonInstanceId)
      server.advertiseSocketPath(instanceSocket)
      const guard = new LegacyV1GuardServer(proxy, (value) => server.bootstrap(value))
      await guard.listen(PREMIND_SOCKET_PATH)
      runtime = { server, guard }
    },
  })
  if (!runtime) throw new Error("LEGACY_GUARD_NOT_BOUND")
  const { server, guard } = runtime
  let daemonLease = server.store.claimDaemonInstanceLease({
    instanceId: server.daemonInstanceId,
    incarnationNonce: randomUUID(),
  })
  let releaseCoordinator = () => {}
  abortStartup = async () => {
    releaseCoordinator()
    server.store.releaseDaemonInstanceLease(daemonLease)
    await guard.close()
  }
  let coordinatorLease = server.store.claimCoordinatorLease(daemonLease)
  releaseCoordinator = () => server.store.releaseCoordinatorLease(coordinatorLease)
  const github = new GitHubClient()
  const discoveryWatcher = new BranchDiscoveryWatcher(server.store, github, server.worktreeBindings)

  const recovery = server.store.recoverFromRestartAsCoordinator(coordinatorLease)
  logger.info("startup recovery", {
    prunedClients: recovery.prunedClients,
    resetBatches: recovery.resetBatches,
    dedupedSessions: recovery.dedupedSessions,
    recoveredSessions: recovery.recoveredSessions,
    recoveredBranchWatchers: recovery.recoveredBranchWatchers,
    recoveredPrWatchers: recovery.recoveredPrWatchers,
  })


  const suspendedAutomaticSubscriptions = server.store.withCoordinatorLease(
    coordinatorLease,
    () => server.store.suspendAutomaticSubscriptions(),
  )
  if (suspendedAutomaticSubscriptions > 0) {
    logger.info("suspended automatic subscriptions pending author verification", {
      suspendedAutomaticSubscriptions,
    })
  }
  const resetInferredPolicies = server.store.resetInferredSubscriptionPolicies()
  if (resetInferredPolicies > 0) {
    logger.info("reset inferred subscription authority pending verification", { resetInferredPolicies })
  }
  // Adaptive per-PR scheduling: active PRs poll every 20s; quiet PRs stretch to
  // 5 minutes. The registry reconstructs canonical actors from SQLite here.
  // A loopback GitHub fixture doesn't need GitHub's production rate limits.
  const fixturePollMs = process.env[GITHUB_API_URL_ENV] ? 250 : undefined
  const prSchedule = new AdaptiveSchedule(
    fixturePollMs ? { tiers: [], idleIntervalMs: fixturePollMs } : undefined,
  )
  const pullRequestWatcher = new PullRequestWatcher(server.store, github, { schedule: prSchedule })

  // Reap sessions whose last_activity_at is older than the staleness threshold.
  // Runs once at startup to clean up any backlog carried across daemon restarts,
  // and periodically while the daemon is up.
  const startupReap = server.store.withCoordinatorLease(
    coordinatorLease,
    () => server.store.reapStaleSessions(PREMIND_SESSION_STALE_MS),
  )
  server.worktreeBindings.closeInactiveSessions()
  if (startupReap.reaped > 0 || startupReap.oldestAgeMs !== null) {
    logger.info("startup reap", {
      reaped: startupReap.reaped,
      oldestAgeMs: startupReap.oldestAgeMs,
      thresholdMs: PREMIND_SESSION_STALE_MS,
    })
  }

  // Prune closed session rows and orphaned PR events at startup so any backlog
  // accumulated while the daemon was down is cleaned up immediately.
  const [startupClosedIdleSessions, startupPrunedSessions, startupPrunedEvents, startupPrunedDaemonLeases, startupPrunedHandoffs] = server.store.withCoordinatorLease(
    coordinatorLease,
    () => [
      server.store.closeIdleSessions(),
      server.store.pruneClosedSessions(PREMIND_CLOSED_SESSION_RETENTION_MS),
      server.store.pruneOrphanedPrEvents(),
      server.store.pruneExpiredDaemonInstanceLeases(),
      server.store.pruneSettledHandoffs(),
    ] as const,
  )
  if (startupClosedIdleSessions > 0 || startupPrunedSessions > 0 || startupPrunedEvents > 0 || startupPrunedDaemonLeases > 0 || startupPrunedHandoffs > 0) {
    logger.info("startup prune", {
      closedIdleSessions: startupClosedIdleSessions,
      prunedClosedSessions: startupPrunedSessions,
      prunedOrphanedEvents: startupPrunedEvents,
      prunedDaemonLeases: startupPrunedDaemonLeases,
      prunedHandoffRecords: startupPrunedHandoffs,
    })
  }

  // Run cache cleanup on startup.
  const detailFiles = new DetailFileWriter()
  const cleanedFiles = server.store.withCoordinatorLease(
    coordinatorLease,
    () => detailFiles.cleanup(),
  )
  if (cleanedFiles > 0) {
    logger.info("detail file cleanup", { removed: cleanedFiles })
  }

  // Startup work can take seconds under load. If the lock was reclaimed in the
  // meantime, another daemon is taking over: leave the socket to it.
  if (!holdsDaemonLock(lock)) {
    logger.warn("daemon lock lost during startup; exiting before listening")
    await abortStartup?.()
    abortStartup = undefined
    server.store.close()
    return
  }
  await server.listen(instanceSocket)
  const publishDescriptor = () => {
    try {
      writeInstanceDescriptor(PREMIND_STATE_DIR, server.describe())
    } catch (error) {
      logger.warn("failed to publish instance descriptor", {
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  const withdrawDescriptor = () => {
    try {
      removeInstanceDescriptor(PREMIND_STATE_DIR, server.daemonInstanceId)
    } catch {
      // A stale descriptor is pruned by the next daemon; never block shutdown.
    }
  }
  publishDescriptor()
  const prunedInstances = await pruneUnreachableInstances(
    PREMIND_STATE_DIR,
    runtimeDir,
    isSocketReachable,
    server.daemonInstanceId,
  )
  if (prunedInstances > 0) logger.info("pruned stale instances", { prunedInstances })

  const discoveryScheduler = new PollScheduler(
    "branch-discovery",
    createDisableGatedTick("branch-discovery", server.store, async () => {
      server.store.withCoordinatorLease(coordinatorLease, () => true)
      await discoveryWatcher.tick()
    }, logger),
    { baseIntervalMs: fixturePollMs ?? 60_000, maxIntervalMs: 180_000, jitterFactor: 0.25 },
  )

  const prScheduler = new PollScheduler(
    "pr-watcher",
    createDisableGatedTick("pr-watcher", server.store, async () => {
      server.store.withCoordinatorLease(coordinatorLease, () => true)
      await pullRequestWatcher.tick()
    }, logger),
    { baseIntervalMs: fixturePollMs ?? 20_000, maxIntervalMs: 120_000, jitterFactor: 0.2 },
  )

  // Wire rate-limit observations from the HTTP client back into the poll
  // schedulers. When either the core (REST) or graphql bucket enters the
  // throttle zone, defer the next tick until the reset time. This both keeps
  // us from tripping GitHub's secondary rate limits and respects Retry-After.
  github.rateLimit.onUpdate((snapshot) => {
    if (!github.rateLimit.isThrottled(snapshot.resource)) return
    // Branch discovery hits REST (core); the PR watcher hits GraphQL.
    if (snapshot.resource === "core") {
      discoveryScheduler.setRateLimitReset(snapshot.resetAtMs)
      logger.warn("rate limit throttled; deferring branch discovery", {
        resource: snapshot.resource,
        remaining: snapshot.remaining,
        resetAtMs: snapshot.resetAtMs,
      })
    } else if (snapshot.resource === "graphql") {
      pullRequestWatcher.setRateLimitReset(snapshot.resetAtMs)
      prScheduler.setRateLimitReset(snapshot.resetAtMs)
      logger.warn("rate limit throttled; deferring pr poll", {
        resource: snapshot.resource,
        remaining: snapshot.remaining,
        resetAtMs: snapshot.resetAtMs,
      })
    }
  })


  if (!server.store.isGloballyDisabled()) {
    server.store.withCoordinatorLease(coordinatorLease, () => true)
    await discoveryWatcher.tick()
  }
  discoveryScheduler.start()
  prScheduler.start()

  const reapInterval = setInterval(() => {
    server.store.withCoordinatorLease(coordinatorLease, () => {
    const result = server.store.reapStaleSessions(PREMIND_SESSION_STALE_MS)
    server.worktreeBindings.closeInactiveSessions()
    const reclaimedHandoffs = server.store.expireStaleHandoffs()
    if (reclaimedHandoffs > 0) {
      logger.info("reclaimed abandoned reminder handoffs", {
        reclaimed: reclaimedHandoffs,
        thresholdMs: PREMIND_REMINDER_HANDOFF_STALE_MS,
      })
    }
    if (result.reaped > 0) {
      logger.info("reaped stale sessions", {
        reaped: result.reaped,
        oldestAgeMs: result.oldestAgeMs,
        thresholdMs: PREMIND_SESSION_STALE_MS,
      })
    }
    const closedIdleSessions = server.store.closeIdleSessions()
    const prunedSessions = server.store.pruneClosedSessions(PREMIND_CLOSED_SESSION_RETENTION_MS)
    const prunedEvents = server.store.pruneOrphanedPrEvents()
    const prunedDaemonLeases = server.store.pruneExpiredDaemonInstanceLeases()
    const prunedHandoffRecords = server.store.pruneSettledHandoffs()
    if (closedIdleSessions > 0 || prunedSessions > 0 || prunedEvents > 0 || prunedDaemonLeases > 0 || prunedHandoffRecords > 0) {
      logger.info("pruned closed sessions and orphaned events", {
        closedIdleSessions,
        prunedClosedSessions: prunedSessions,
        prunedOrphanedEvents: prunedEvents,
        prunedDaemonLeases,
        prunedHandoffRecords,
      })
    }
    })
  }, STALENESS_SWEEP_INTERVAL_MS)
  if (typeof reapInterval.unref === "function") reapInterval.unref()

  let authorityStopping = false
  let lastAuthorityRenewalAt = Date.now()
  const authorityInterval = setInterval(() => {
    publishDescriptor()
    const now = Date.now()
    const gapMs = now - lastAuthorityRenewalAt
    const renewal = server.store.renewAuthority(daemonLease, coordinatorLease, now)
    if (renewal.outcome === "lost") {
      authorityStopping = true
      logger.error("daemon authority taken over by another instance; self-demoting", {
        reason: renewal.reason,
        sinceLastRenewalMs: gapMs,
      })
    } else {
      daemonLease = renewal.daemon
      coordinatorLease = renewal.coordinator
      lastAuthorityRenewalAt = now
      if (renewal.outcome === "reclaimed") {
        // The renewal interval is 10s and the lease TTL 30s, so a gap past the
        // TTL means the process was suspended or its event loop stalled.
        logger.warn("reclaimed expired daemon authority after a stall", {
          sinceLastRenewalMs: gapMs,
          leaseTtlMs: PREMIND_DAEMON_LEASE_TTL_MS,
          daemonGeneration: renewal.daemon.generation,
          coordinatorGeneration: renewal.coordinator.generation,
        })
      }
    }
    if (!authorityStopping) return
    clearInterval(authorityInterval)
    clearInterval(reapInterval)
    discoveryScheduler.stop()
    prScheduler.stop()
    pullRequestWatcher.close()
    void guard.close()
      .then(() => server.close(instanceSocket))
      .finally(() => {
        withdrawDescriptor()
        releaseDaemonLock(lock)
      })
      .finally(() => process.exit(1))
  }, 10_000)
  if (typeof authorityInterval.unref === "function") authorityInterval.unref()
  // A daemon whose lock was reclaimed (for example after it stopped answering)
  // must stop polling and writing so two daemons never run side by side.
  const lockCheckInterval = setInterval(() => {
    if (refreshDaemonLock(lock)) return
    logger.warn("daemon lock taken over by another daemon; shutting down")
    lifecycle.requestStop("lock-lost")
  }, DAEMON_LOCK_CHECK_INTERVAL_MS)
  if (typeof lockCheckInterval.unref === "function") lockCheckInterval.unref()

  const lifecycle = new DaemonLifecycleRuntime({
    hasDemand: () => server.hasDemand(),
    graceMs: PREMIND_IDLE_SHUTDOWN_GRACE_MS,
    onStopping: async (reason) => {
      clearInterval(reapInterval)
      clearInterval(authorityInterval)
      clearInterval(lockCheckInterval)
      discoveryScheduler.stop()
      prScheduler.stop()
      pullRequestWatcher.close()
      await guard.close()
      server.store.releaseCoordinatorLease(coordinatorLease)
      server.store.releaseDaemonInstanceLease(daemonLease)
      logger.info("graceful shutdown", { reason })
      withdrawDescriptor()
      await server.close(instanceSocket)
      releaseDaemonLock(lock)
    },
    onStopped: () => process.exit(0),
    onError: (error) => {
      logger.error("graceful shutdown failed", {
        error: error instanceof Error ? error.message : String(error),
      })
      process.exit(1)
    },
  })
  server.setDemandChangeListener(() => lifecycle.evaluateDemand())
  // A strictly newer build asked to take over: drain through the normal
  // graceful shutdown, which releases the daemon lock for its successor.
  server.setHandoverListener(() => lifecycle.requestStop("handover"))
  lifecycle.start()
  abortStartup = undefined

  const cleanup = () => lifecycle.requestStop("signal")
  process.on("SIGINT", cleanup)
  process.on("SIGTERM", cleanup)
}

void main().catch(async (error) => {
  logger.error("fatal error", { error: error instanceof Error ? error.message : String(error) })
  try {
    await abortStartup?.()
  } catch (cleanupError) {
    logger.warn("startup cleanup failed", {
      error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
    })
  }
  process.exit(1)
})
