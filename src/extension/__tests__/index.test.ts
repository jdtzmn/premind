import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
	SESSION_PAUSED_DELIVERY_MESSAGE,
	SESSION_PAUSED_MESSAGE,
	SESSION_RESUMED_MESSAGE,
} from "../../shared/session-pause.ts";
import { describe, test } from "node:test";
import {
	createPremindPiExtension,
	renderPremindPiStatus,
	renderPremindReminderText,
	STATUS_POLL_STALE_MS,
} from "../index.ts";
import { formatSubscriptionConfirmation } from "../../shared/subscription-confirmation.ts";
import { PremindDaemonClient } from "../../client/daemon-client.ts";
import type {
	DebugStatusResponse,
	RegisterSessionPayload,
	ReminderBatch,
	SubscriptionWritePolicy,
} from "../../shared/schema.ts";

const status: DebugStatusResponse = {
	daemon: {
		protocolVersion: 1,
		heartbeatMs: 10_000,
		leaseTtlMs: 30_000,
		idleShutdownGraceMs: 15_000,
	},
	globallyDisabled: false,
	activeClients: 1,
	activeSessions: 1,
	closedSessions: 0,
	activeWatchers: 1,
	lastReapAt: null,
	lastReapCount: 0,
	sessions: [
		{
			sessionId: "session-1",
			host: "pi",
			repo: "owner/repo",
			branch: "feature/pi",
			prNumber: 123,
			status: "active",
			busyState: "idle",
			pendingReminderCount: 2,
		},
	],
};

const reminderBatch: ReminderBatch = {
	batchId: "batch-1",
	sessionId: "/tmp/session.jsonl",
	reminderText: "<premind-reminder>new PR context</premind-reminder>",
	events: [
		{
			eventId: "event-1",
			kind: "issue_comment.created",
			priority: "high",
			summary: "New PR comment",
		},
	],
};

const secondReminderBatch: ReminderBatch = {
	...reminderBatch,
	batchId: "batch-2",
	reminderText: "<premind-reminder>more PR context</premind-reminder>",
	events: [
		{
			eventId: "event-2",
			kind: "review.submitted",
			priority: "medium",
			summary: "New PR review",
		},
	],
};

type CommandContext = {
	cwd?: string;
	sessionManager?: { getSessionFile: () => string | undefined };
	ui: { notify: (message: string, level: string) => void };
};

type CommandDefinition = {
	handler: (args: string, ctx: CommandContext) => Promise<void>;
};

type ToolResult = { content: Array<{ type: "text"; text: string }> };

type ToolDefinition = {
	name: string;
	description?: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	execute: (
		toolCallId: string,
		params: Record<string, unknown>,
		signal?: AbortSignal,
		onUpdate?: unknown,
		ctx?: unknown,
	) => Promise<ToolResult>;
};

type EventContext = {
	cwd: string;
	hasUI: boolean;
	isIdle: () => boolean;
	sessionManager: { getSessionFile: () => string | undefined };
	ui: {
		notify: (message: string, level: string) => void;
		setStatus: (key: string, value?: string) => void;
	};
};

type EventHandler = (event: unknown, ctx: EventContext) => Promise<void>;

type SentMessage = {
	message: unknown;
	options: unknown;
};

const createMockPi = () => {
	const renderers = new Map<
		string,
		(message: { details?: ReminderBatch }) => unknown
	>();
	const commands = new Map<string, CommandDefinition>();
	const tools = new Map<string, ToolDefinition>();
	const events = new Map<string, EventHandler>();
	const sentMessages: SentMessage[] = [];
	return {
		renderers,
		commands,
		tools,
		events,
		sentMessages,
		pi: {
			on(name: string, handler: EventHandler) {
				events.set(name, handler);
			},
			registerMessageRenderer(
				name: string,
				renderer: (message: { details?: ReminderBatch }) => unknown,
			) {
				renderers.set(name, renderer);
			},
			registerCommand(name: string, definition: CommandDefinition) {
				commands.set(name, definition);
			},
			registerTool(definition: ToolDefinition) {
				tools.set(definition.name, definition);
			},
			sendMessage(message: unknown, options: unknown) {
				sentMessages.push({ message, options });
			},
		},
	};
};

const createEventContext = (isIdle: () => boolean = () => true) => {
	const notifications: Array<{ message: string; level: string }> = [];
	const statuses: Array<{ key: string; value?: string }> = [];
	const ctx: EventContext = {
		cwd: "/tmp/project",
		hasUI: true,
		isIdle,
		sessionManager: { getSessionFile: () => "/tmp/session.jsonl" },
		ui: {
			notify(message: string, level: string) {
				notifications.push({ message, level });
			},
			setStatus(key: string, value?: string) {
				statuses.push({ key, value });
			},
		},
	};
	return { ctx, notifications, statuses };
};

const createCommandContext = (
	notifications: Array<{ message: string; level: string }> = [],
): CommandContext => ({
	cwd: "/tmp/project",
	sessionManager: { getSessionFile: () => "/tmp/session.jsonl" },
	ui: {
		notify(message: string, level: string) {
			notifications.push({ message, level });
		},
	},
});

const createClient = (
	options: {
		pruneResult?: { sessions: number; reminderBatches: number };
		pendingBatch?: ReminderBatch | null;
		pendingBatches?: ReminderBatch[];
		statusResult?: DebugStatusResponse;
		subscriptionResult?: { writePolicy?: SubscriptionWritePolicy };
	} = {},
) => {
	const operations: string[] = [];
	const registeredSessions: Array<Omit<RegisterSessionPayload, "clientId">> = [];
	const pendingBatches = [
		...(options.pendingBatches ??
			(options.pendingBatch ? [options.pendingBatch] : [])),
	];
	let claimedBundleSize = 0;
	return {
		operations,
		registeredSessions,
		client: {
			registerClient: async (projectRoot: string, sessionSource?: string) => {
				operations.push(`registerClient:${projectRoot}:${sessionSource ?? "none"}`);
				return { heartbeatMs: 1_000 };
			},
			heartbeat: async () => {
				operations.push("heartbeat");
			},
			release: async () => {
				operations.push("release");
			},
			registerSession: async (
				payload: Omit<RegisterSessionPayload, "clientId">,
			) => {
				registeredSessions.push(payload);
				operations.push(
					`registerSession:${payload.sessionId}:${payload.repo}:${payload.branch}`,
				);
			},
			ensureSessionControl: async ({
				sessionId,
				paused,
			}: {
				sessionId: string;
				paused: boolean;
			}) => {
				operations.push(`ensureSessionControl:${sessionId}:${paused}`);
			},
			releaseSessionOwner: async (sessionId: string) => {
				operations.push(`releaseSessionOwner:${sessionId}`);
			},
			pauseSession: async (sessionId: string) => {
				operations.push(`pauseSession:${sessionId}`);
			},
			resumeSession: async (sessionId: string) => {
				operations.push(`resumeSession:${sessionId}`);
			},
			activateWorktree: async (payload: { sessionId: string; path: string }) => {
				operations.push(`activateWorktree:${payload.sessionId}:${payload.path}`);
			},
			subscribe: async (payload: {
				sessionId: string;
				prNumber: number;
				repo?: string;
				writePolicy?: "user-authorized" | "observe-only";
			}) => {
				operations.push(
					`subscribe:${payload.sessionId}:${payload.repo ?? "default"}:${payload.prNumber}:${payload.writePolicy ?? "inferred"}`,
				);
				return { subscription: options.subscriptionResult ?? { writePolicy: payload.writePolicy ?? "observe-only" } };
			},
			unsubscribe: async (payload: {
				sessionId: string;
				prNumber: number;
				repo?: string;
			}) => {
				operations.push(
					`unsubscribe:${payload.sessionId}:${payload.repo ?? "default"}:${payload.prNumber}`,
				);
			},
			setGlobalDisabled: async (disabled: boolean) => {
				operations.push(`setGlobalDisabled:${disabled}`);
				return { disabled };
			},
			updateSessionState: async (payload: {
				sessionId: string;
				busyState: string;
			}) => {
				operations.push(
					`updateSessionState:${payload.sessionId}:${payload.busyState}`,
				);
			},
			claimReminderBundle: async (sessionId: string) => {
				operations.push(`claimReminderBundle:${sessionId}`);
				const batches = pendingBatches.splice(0);
				claimedBundleSize = batches.length;
				return {
					bundle:
						batches.length > 0
							? {
									handoffId: "00000000-0000-4000-8000-000000000001",
									batches,
								}
							: null,
				};
			},
			ackReminderBundle: async (payload: {
				sessionId: string;
				handoffId: string;
				state: string;
			}) => {
				operations.push(
					`ackReminderBundle:${payload.sessionId}:${payload.state}`,
				);
				const acknowledged = claimedBundleSize;
				claimedBundleSize = 0;
				return { acknowledged };
			},
			getPendingReminder: async (sessionId: string) => {
				operations.push(`getPendingReminder:${sessionId}`);
				return { batch: pendingBatches.shift() ?? null };
			},
			ackReminder: async (payload: {
				batchId: string;
				sessionId: string;
				state: string;
			}) => {
				operations.push(
					`ackReminder:${payload.batchId}:${payload.sessionId}:${payload.state}`,
				);
			},
			debugStatus: async () => options.statusResult ?? status,
			pruneClosedSessions: async () =>
				options.pruneResult ?? { sessions: 0, reminderBatches: 0 },
		},
	};
};

describe("premind Pi extension", () => {
	test("registers namespaced commands, lifecycle handlers, and status tool", () => {
		const mock = createMockPi();
		const client = createClient();
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		assert.ok(mock.events.has("session_start"));
		assert.ok(mock.events.has("session_shutdown"));
		assert.ok(mock.events.has("agent_start"));
		assert.ok(mock.events.has("agent_end"));
		assert.ok(mock.events.has("turn_end"));
		assert.ok(mock.renderers.has("premind-reminder"));
		assert.ok(mock.commands.has("premind:status"));
		assert.ok(mock.commands.has("premind:doctor"));
		assert.ok(mock.commands.has("premind:enable"));
		assert.ok(mock.commands.has("premind:disable"));
		assert.ok(mock.commands.has("premind:prune"));
		assert.ok(mock.commands.has("premind:set-active-checkout"));
		assert.equal(mock.commands.has("premind:activate-worktree"), false);
		assert.ok(mock.commands.has("premind:subscribe"));
		assert.ok(mock.commands.has("premind:unsubscribe"));
		assert.ok(mock.commands.has("premind:pause"));
		assert.ok(mock.commands.has("premind:resume"));
		assert.ok(mock.commands.has("premind:deliver"));
		assert.ok(mock.commands.has("premind:flush"));
		assert.ok(mock.tools.has("premind_pause"));
		assert.ok(mock.tools.has("premind_resume"));
		assert.ok(mock.tools.has("premind_deliver"));
		assert.ok(mock.tools.has("premind_doctor"));
		assert.ok(mock.tools.has("premind_enable"));
		assert.ok(mock.tools.has("premind_disable"));
		assert.ok(mock.tools.has("premind_set_active_checkout"));
		assert.equal(mock.tools.has("premind_activate_worktree"), false);
		assert.ok(mock.tools.has("premind_subscribe"));
		assert.ok(mock.tools.has("premind_unsubscribe"));
		assert.ok(mock.tools.has("premind_status"));
		const activeCheckoutTool = mock.tools.get("premind_set_active_checkout");
		assert.ok(activeCheckoutTool);
		assert.equal(
			activeCheckoutTool.description,
			"Set the active Git checkout for the current premind session. Call this at the start of any PR work, including when already in the startup checkout, and again after switching branches or worktrees before creating or following a PR.",
		);
		assert.deepEqual(activeCheckoutTool.promptGuidelines, [
			"Call premind_set_active_checkout at the start of any PR work, including when already in the startup checkout, and again after switching branches before creating or following a PR.",
		]);
		const subscribeTool = mock.tools.get("premind_subscribe");
		assert.ok(subscribeTool);
		assert.equal(
			subscribeTool.description,
			"Mandatory PR tracking: Immediately call this tool after creating, opening, discovering, or beginning work on a pull request. Do this before reporting the PR URL or status to the user. Applies after gh pr create, gh stack submit, gh stack link, or any equivalent GitHub operation.",
		);
	});

	test("renders reminder messages as concise PR change bullets", () => {
		assert.equal(
			renderPremindReminderText({
				...reminderBatch,
				events: [
					{
						eventId: "low",
						kind: "label.added",
						priority: "low",
						summary: "labels changed",
					},
					{
						eventId: "high",
						kind: "check.failed",
						priority: "high",
						summary: "CI failed: npm run check",
					},
					{
						eventId: "medium",
						kind: "pr.synchronized",
						priority: "medium",
						summary: "branch synchronized",
					},
					{
						eventId: "high-2",
						kind: "review_comment.created",
						priority: "high",
						summary: "alice commented on src/extension/index.ts",
					},
				],
			}),
			[
				"[premind] 4 PR updates",
				"- CI failed: npm run check",
				"- alice commented on src/extension/index.ts",
				"- branch synchronized",
				"- 1 more update queued",
			].join("\n"),
		);
	});

	test("renders reminder messages with themed notification colors", () => {
		const theme = {
			fg(color: string, text: string) {
				return `<${color}>${text}</${color}>`;
			},
		};

		assert.equal(
			renderPremindReminderText(reminderBatch, theme as never),
			[
				"<warning>[premind]</warning> <accent>1 PR update</accent>",
				"<dim>- New PR comment</dim>",
			].join("\n"),
		);
	});

	test("renders Pi status with a shortened session id", () => {
		assert.equal(
			renderPremindPiStatus(
				{
					...status,
					sessions: [
						{
							...status.sessions[0],
							sessionId:
								"/Users/jacob/.pi/agent/sessions/project/2026-07-18T05-45-33-751Z_019f73c2-2f37-7098-88f3-a096cda8ea14.jsonl",
						},
					],
				},
				"v0.1.0 (abcdef)",
			),
			[
				"premind: v0.1.0 (abcdef) · 1 active session",
				"clients 1 · watchers 1",
				"- owner/repo @ feature/pi (PR #123) | active/idle | pending 2 | session …a096cda8ea14",
			].join("\n"),
		);
		assert.match(renderPremindPiStatus(status, "v0.1.0", "session-1"), /session session-1 \(current\)/);
	});

	test("renders Pi status worktree and qualified subscriptions", () => {
		assert.match(
			renderPremindPiStatus({
				...status,
				sessions: [
					{
						...status.sessions[0],
						worktreeBinding: {
							root: "/repo/.trees/pi",
							gitDir: "/repo/.git/worktrees/pi",
							repo: "owner/repo",
							branch: "feature/pi",
							headSha: "abc123",
							state: "watching",
							updatedAt: 1,
						},
						subscriptions: [
							{
								repo: "other/repo",
								prNumber: 456,
								source: "manual",
								writePolicy: "observe-only",
								state: "active",
								pendingEventCount: 4,
							},
						],
					},
				],
			}),
			/worktree owner\/repo @ feature\/pi \(watching\) \| subscriptions other\/repo#456 \(manual\/observe-only\/active, pending 4\)/,
		);
	});

	test("session_start registers the Pi session with repo and branch", async () => {
		const mock = createMockPi();
		const client = createClient();
		const { ctx, statuses } = createEventContext();
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const handler = mock.events.get("session_start");
		assert.ok(handler);
		await handler({}, ctx);

		assert.deepEqual(client.registeredSessions, [
			{
				sessionId: "/tmp/session.jsonl",
				host: "pi",
				repo: "owner/repo",
				branch: "feature/pi",
				isPrimary: true,
				status: "active",
				busyState: "idle",
			},
		]);
		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/pi",
			"activateWorktree:/tmp/session.jsonl:/tmp/project",
		]);
		assert.deepEqual(statuses, [{ key: "premind", value: undefined }]);
	});

	test("session_start shows pending count in the statusbar", async () => {
		const mock = createMockPi();
		const client = createClient({
			statusResult: {
				...status,
				sessions: [
					{
						sessionId: "/tmp/session.jsonl",
						host: "pi",
						repo: "owner/repo",
						branch: "feature/pi",
						prNumber: 123,
						status: "active",
						busyState: "idle",
						pendingReminderCount: 4,
					},
				],
			},
		});
		const { ctx, statuses } = createEventContext();
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const handler = mock.events.get("session_start");
		assert.ok(handler);
		await handler({}, ctx);

		assert.deepEqual(statuses.at(-1), { key: "premind", value: " 4 pending" });
	});

	test("session_shutdown keeps the Pi session (dormant) and releases the client", async () => {
		const mock = createMockPi();
		const client = createClient();
		const { ctx, statuses } = createEventContext();
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const start = mock.events.get("session_start");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(shutdown);
		await start({}, ctx);
		await shutdown({ reason: "reload" }, ctx);

		assert.equal(
			client.operations.some((operation) => operation.startsWith("unregisterSession")),
			false,
			"a reload must not delete the session and cascade its subscriptions away",
		);
		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/pi",
			"activateWorktree:/tmp/session.jsonl:/tmp/project",
			"releaseSessionOwner:/tmp/session.jsonl",
			"release",
		]);
		assert.deepEqual(statuses.at(-1), { key: "premind", value: undefined });
	});

	test("in-flight status polling tolerates a context invalidated before shutdown", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const mock = createMockPi();
		const client = createClient();
		const { ctx, statuses } = createEventContext();
		let statusCalls = 0;
		let markPollStarted!: () => void;
		let resolvePoll!: (value: DebugStatusResponse) => void;
		const pollStarted = new Promise<void>((resolve) => {
			markPollStarted = resolve;
		});
		const pollResult = new Promise<DebugStatusResponse>((resolve) => {
			resolvePoll = resolve;
		});
		client.client.debugStatus = async () => {
			statusCalls++;
			if (statusCalls === 1) return status;
			markPollStarted();
			return pollResult;
		};

		let contextIsStale = false;
		Object.defineProperty(ctx, "hasUI", {
			get() {
				if (contextIsStale) {
					throw new Error(
						"This extension ctx is stale after session replacement or reload.",
					);
				}
				return true;
			},
		});
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 5_000 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const start = mock.events.get("session_start");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(shutdown);
		await start({}, ctx);
		t.mock.timers.tick(5_000);
		await pollStarted;
		const statusCountBeforeInvalidation = statuses.length;
		contextIsStale = true;
		resolvePoll(status);
		await new Promise<void>((resolve) => setImmediate(resolve));

		assert.equal(statuses.length, statusCountBeforeInvalidation);
		await shutdown({}, ctx);
	});

	test("status polling wakes an already-idle session when a reminder arrives later", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const mock = createMockPi();
		const client = createClient();
		const { ctx } = createEventContext();
		let pendingBatch: ReminderBatch | null = null;
		client.client.claimReminderBundle = async (sessionId: string) => {
			client.operations.push(`claimReminderBundle:${sessionId}`);
			const batches = pendingBatch ? [pendingBatch] : [];
			pendingBatch = null;
			return {
				bundle:
					batches.length > 0
						? {
								handoffId: "00000000-0000-4000-8000-000000000001",
								batches,
							}
						: null,
			};
		};
		client.client.ackReminderBundle = async (payload: {
			sessionId: string;
			handoffId: string;
			state: string;
		}) => {
			client.operations.push(
				`ackReminderBundle:${payload.sessionId}:${payload.state}`,
			);
			return { acknowledged: 1 };
		};
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 5_000 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const start = mock.events.get("session_start");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(shutdown);
		await start({}, ctx);

		// The session was already idle when this reminder became pending. No future
		// Pi lifecycle event should be required to wake it.
		pendingBatch = reminderBatch;
		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));

		assert.deepEqual(mock.sentMessages, [
			{
				message: {
					customType: "premind-reminder",
					content: reminderBatch.reminderText,
					display: true,
					details: reminderBatch,
				},
				options: { deliverAs: "followUp", triggerTurn: true },
			},
		]);
		assert.ok(
			client.operations.includes(
				"ackReminderBundle:/tmp/session.jsonl:confirmed",
			),
		);
		await shutdown({}, ctx);
	});

	test("status polling retries a session attach that failed at session_start", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const mock = createMockPi();
		const client = createClient({ pendingBatch: reminderBatch });
		const { ctx, notifications } = createEventContext();
		const registerSession = client.client.registerSession;
		let registrations = 0;
		client.client.registerSession = async (payload) => {
			// A reloaded instance races the previous instance's unexpired lease.
			if (++registrations === 1) throw new Error("SESSION_BUSY: /tmp/session.jsonl");
			await registerSession(payload);
		};
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 5_000 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const start = mock.events.get("session_start");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(shutdown);
		await start({}, ctx);
		assert.match(notifications[0]?.message ?? "", /SESSION_BUSY/);

		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));

		assert.ok(
			client.operations.includes(
				"registerSession:/tmp/session.jsonl:owner/repo:feature/pi",
			),
		);
		assert.equal(mock.sentMessages.length, 1);
		await shutdown({}, ctx);
	});

	test("status polling recovers after a daemon request that never settles", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "Date"] });
		const mock = createMockPi();
		const client = createClient({ pendingBatch: reminderBatch });
		const { ctx } = createEventContext();
		let statusCalls = 0;
		client.client.debugStatus = async () => {
			statusCalls++;
			// The first poll's request is lost with its daemon and never settles.
			if (statusCalls === 2) return new Promise<DebugStatusResponse>(() => {});
			return status;
		};
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 5_000 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const start = mock.events.get("session_start");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(shutdown);
		await start({}, ctx);

		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(statusCalls, 2);

		// While the stuck poll is still recent, later ticks must not overlap it.
		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(statusCalls, 2);
		assert.equal(mock.sentMessages.length, 0);

		// Once the stuck poll is stale, polling resumes and delivers.
		t.mock.timers.tick(STATUS_POLL_STALE_MS);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mock.sentMessages.length, 1);
		await shutdown({}, ctx);
	});

	test("status polling never delivers while the Pi agent is busy", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const mock = createMockPi();
		const client = createClient({ pendingBatch: reminderBatch });
		let idle = false;
		const { ctx } = createEventContext(() => idle);
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 5_000 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const start = mock.events.get("session_start");
		const agentStart = mock.events.get("agent_start");
		const agentEnd = mock.events.get("agent_end");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(agentStart);
		assert.ok(agentEnd);
		assert.ok(shutdown);
		await start({}, ctx);
		await agentStart({}, ctx);

		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mock.sentMessages.length, 0);
		assert.equal(
			client.operations.some((operation) =>
				operation.startsWith("getPendingReminder:"),
			),
			false,
		);

		idle = true;
		await agentEnd({}, ctx);
		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(mock.sentMessages.length, 1);
		await shutdown({}, ctx);
	});

	test("turn end queues all pending reminders in one follow-up before agent end", async () => {
		const mock = createMockPi();
		const client = createClient({
			pendingBatches: [reminderBatch, secondReminderBatch],
		});
		const { ctx, statuses } = createEventContext();
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const startSession = mock.events.get("session_start");
		const agentStart = mock.events.get("agent_start");
		const agentEnd = mock.events.get("agent_end");
		const turnEnd = mock.events.get("turn_end");
		assert.ok(startSession);
		assert.ok(agentStart);
		assert.ok(agentEnd);
		assert.ok(turnEnd);

		await startSession({}, ctx);
		await agentStart({}, ctx);

		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/pi",
			"activateWorktree:/tmp/session.jsonl:/tmp/project",
			"updateSessionState:/tmp/session.jsonl:busy",
		]);
		assert.deepEqual(mock.sentMessages, []);

		await turnEnd({}, ctx);
		await agentEnd({}, ctx);

		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/pi",
			"activateWorktree:/tmp/session.jsonl:/tmp/project",
			"updateSessionState:/tmp/session.jsonl:busy",
			"claimReminderBundle:/tmp/session.jsonl",
			"ackReminderBundle:/tmp/session.jsonl:confirmed",
			"updateSessionState:/tmp/session.jsonl:idle",
		]);
		assert.deepEqual(mock.sentMessages, [
			{
				message: {
					customType: "premind-reminder",
					content: `${reminderBatch.reminderText}\n\n${secondReminderBatch.reminderText}`,
					display: true,
					details: {
						...reminderBatch,
						reminderText: `${reminderBatch.reminderText}\n\n${secondReminderBatch.reminderText}`,
						events: [...reminderBatch.events, ...secondReminderBatch.events],
					},
				},
				options: { deliverAs: "followUp", triggerTurn: true },
			},
		]);
		assert.deepEqual(statuses.at(-1), { key: "premind", value: undefined });
	});

	test("turn end abandons delivery when the session changes", async () => {
		const mock = createMockPi();
		const client = createClient();
		const { ctx } = createEventContext();
		let resolvePending!: (value: {
			bundle: { handoffId: string; batches: ReminderBatch[] } | null;
		}) => void;
		const pendingResult = new Promise<{
			bundle: { handoffId: string; batches: ReminderBatch[] } | null;
		}>((resolve) => {
			resolvePending = resolve;
		});
		client.client.claimReminderBundle = async (sessionId: string) => {
			client.operations.push(`claimReminderBundle:${sessionId}`);
			return pendingResult;
		};
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const startSession = mock.events.get("session_start");
		const turnEnd = mock.events.get("turn_end");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(startSession);
		assert.ok(turnEnd);
		assert.ok(shutdown);

		await startSession({}, ctx);
		const delivery = turnEnd({}, ctx);
		await shutdown({}, ctx);
		resolvePending({
			bundle: {
				handoffId: "00000000-0000-4000-8000-000000000001",
				batches: [reminderBatch],
			},
		});
		await delivery;

		assert.deepEqual(mock.sentMessages, []);
		assert.ok(
			client.operations.includes(
				"ackReminderBundle:/tmp/session.jsonl:failed",
			),
		);
	});

	test("turn end marks failed deliveries and reports the error", async () => {
		const mock = createMockPi();
		const client = createClient({ pendingBatch: reminderBatch });
		const { ctx, notifications, statuses } = createEventContext();
		mock.pi.sendMessage = () => {
			throw new Error("send failed");
		};
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const startSession = mock.events.get("session_start");
		const turnEnd = mock.events.get("turn_end");
		assert.ok(startSession);
		assert.ok(turnEnd);

		await startSession({}, ctx);
		await turnEnd({}, ctx);

		assert.ok(
			client.operations.includes(
				"ackReminderBundle:/tmp/session.jsonl:failed",
			),
		);
		assert.deepEqual(statuses.at(-1), { key: "premind", value: " error" });
		assert.deepEqual(notifications.at(-1), {
			message: "premind automatic delivery failed: send failed",
			level: "error",
		});
	});

	test("/premind:status renders only the current session", async () => {
		const mock = createMockPi();
		const client = createClient({ statusResult: { ...status, sessions: [{ ...status.sessions[0]!, sessionId: "/tmp/session.jsonl" }] } });
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const command = mock.commands.get("premind:status");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]?.level, "info");
		assert.match(notifications[0]?.message ?? "", /owner\/repo @ feature\/pi · active\/idle · 2 pending/);
		assert.match(notifications[0]?.message ?? "", /Watching 0 PRs · branch PR #123 \(not watched\)/);
		assert.doesNotMatch(notifications[0]?.message ?? "", /session-1/);
	});

	test("/premind:debug-status preserves the daemon inventory", async () => {
		const mock = createMockPi();
		const client = createClient();
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({ createDaemonClient: () => client.client, config: { statusPollIntervalMs: 0 } })(mock.pi as never);
		await mock.commands.get("premind:debug-status")!.handler("", createCommandContext(notifications));
		assert.match(notifications[0]?.message ?? "", /premind: v\d+\.\d+\.\d+/);
		assert.match(notifications[0]?.message ?? "", /owner\/repo @ feature\/pi/);
	});

test("Pi interactive status colors Unicode signals without styling tool text", async () => {
  const mock = createMockPi();
  const now = Date.now();
  const snapshot = (number: number, state: string) => ({ title: `PR ${number}`, url: `https://github.com/owner/repo/pull/${number}`, state: "OPEN", isDraft: false, mergeStateStatus: state, reviewDecision: "APPROVED", checks: [{ state: state === "DIRTY" ? "fail" : "pass" }], fetchedAt: now });
  const client = createClient({ statusResult: { ...status, sessions: [{ ...status.sessions[0]!, sessionId: "/tmp/session.jsonl", subscriptions: [
    { repo: "owner/repo", prNumber: 123, source: "automatic", writePolicy: "owned-active", state: "active", pendingEventCount: 0, snapshot: snapshot(123, "CLEAN") },
    { repo: "owner/repo", prNumber: 124, source: "manual", writePolicy: "observe-only", state: "active", pendingEventCount: 0, snapshot: snapshot(124, "DIRTY") },
  ] }] } as DebugStatusResponse });
  createPremindPiExtension({ createDaemonClient: () => client.client, config: { statusPollIntervalMs: 0 } })(mock.pi as never);
  const ctx = createCommandContext() as CommandContext & { hasUI: boolean; ui: CommandContext["ui"] & { custom: (factory: (...args: never[]) => { render: (width: number) => string[] }) => Promise<void> } };
  ctx.hasUI = true;
  let rendered = "";
  ctx.ui.custom = async (factory) => {
    const component = factory(null as never, { fg: (color: string, text: string) => `<${color}>${text}</${color}>` } as never, null as never, (() => {}) as never);
    rendered = component.render(120).join("\n");
  };
  await mock.commands.get("premind:status")!.handler("", ctx);
  assert.match(rendered, /<success>✓ ready to merge<\/success>/);
  assert.match(rendered, /<error>✗ conflicts, CI failing<\/error>/);
  assert.match(rendered, /https:\/\/github.com\/owner\/repo\/pull\/123/);
  const plain = await mock.tools.get("premind_status")!.execute("call", {}, undefined, undefined, createCommandContext());
  assert.match(plain.content[0].text, /✓ ready to merge/);
  assert.doesNotMatch(plain.content[0].text, /<success>|\u001b/);
});

	test("/premind:doctor reports Pi runtime and delivery health", async () => {
		const mock = createMockPi();
		const client = createClient();
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const command = mock.commands.get("premind:doctor");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		assert.match(notifications[0]?.message ?? "", /premind doctor v\d+\.\d+\.\d+/);
		assert.match(notifications[0]?.message ?? "", /host: pi/);
		assert.match(notifications[0]?.message ?? "", /daemon: reachable \(protocol 1\)/);
		assert.match(notifications[0]?.message ?? "", /follow-up messages can wake an idle Pi session/);
		assert.match(notifications[0]?.message ?? "", /daemon lock: /);
		assert.match(notifications[0]?.message ?? "", /idle sessions with pending reminders: /);
	});

	test("/premind:doctor flags idle sessions holding reminders and a stuck idle poll", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "Date"] });
		const mock = createMockPi();
		const client = createClient();
		let statusCalls = 0;
		const stalledStatus: DebugStatusResponse = {
			...status,
			sessions: status.sessions.map((session) => ({
				...session,
				busyState: "idle" as const,
				pendingReminderCount: 48,
			})),
		};
		client.client.debugStatus = async () => {
			statusCalls++;
			if (statusCalls === 2) return new Promise<DebugStatusResponse>(() => {});
			return stalledStatus;
		};
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 5_000 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);
		const start = mock.events.get("session_start");
		const shutdown = mock.events.get("session_shutdown");
		assert.ok(start);
		assert.ok(shutdown);
		const { ctx } = createEventContext();
		await start({}, ctx);
		t.mock.timers.tick(5_000);
		await new Promise<void>((resolve) => setImmediate(resolve));
		// Move the clock past the stale threshold without firing the next poll.
		t.mock.timers.setTime(Date.now() + STATUS_POLL_STALE_MS);

		const command = mock.commands.get("premind:doctor");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		const message = notifications[0]?.message ?? "";
		assert.match(message, /idle delivery poll: stuck for \d+s/);
		assert.match(message, /idle sessions with pending reminders: .+\(48\)/);
		await shutdown({}, ctx);
	});

	test("global polling commands and tools target the daemon-wide switch", async () => {
		const mock = createMockPi();
		const client = createClient();
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const disable = mock.commands.get("premind:disable");
		const enable = mock.commands.get("premind:enable");
		const disableTool = mock.tools.get("premind_disable");
		const enableTool = mock.tools.get("premind_enable");
		assert.ok(disable);
		assert.ok(enable);
		assert.ok(disableTool);
		assert.ok(enableTool);

		for (const tool of [disableTool, enableTool]) {
			assert.match(tool.description ?? "", /globally, for every session and project/);
			assert.match(tool.description ?? "", /only when the user explicitly asks/);
			for (const params of [{}, { confirmGlobal: false }]) {
				await assert.rejects(
					tool.execute("tool-unconfirmed", params, undefined, undefined, {}),
					/refused to (disable|enable) polling globally.*confirmGlobal: true/,
				);
			}
		}
		assert.match(disableTool.description ?? "", /use the session pause tool instead/);
		assert.match(enableTool.description ?? "", /use the session resume tool instead/);
		assert.deepEqual(client.operations, []);

		await disable.handler("", createCommandContext(notifications));
		await enable.handler("", createCommandContext(notifications));
		const disabled = await disableTool.execute(
			"tool-1",
			{ confirmGlobal: true },
			undefined,
			undefined,
			{},
		);
		await enableTool.execute("tool-2", { confirmGlobal: true }, undefined, undefined, {});

		assert.deepEqual(client.operations, [
			"setGlobalDisabled:true",
			"setGlobalDisabled:false",
			"setGlobalDisabled:true",
			"setGlobalDisabled:false",
		]);
		assert.deepEqual(
			notifications.map(({ message }) => message),
			[
				"premind polling is disabled globally, across all sessions and projects.",
				"premind polling is enabled globally, across all sessions and projects.",
			],
		);
		assert.equal(
			disabled.content[0]?.text,
			"premind polling is disabled globally, across all sessions and projects.",
		);
	});

	test("/premind:prune prunes closed sessions", async () => {
		const mock = createMockPi();
		const client = createClient({
			pruneResult: { sessions: 401, reminderBatches: 17 },
		});
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const command = mock.commands.get("premind:prune");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		assert.equal(notifications.length, 1);
		assert.equal(notifications[0]?.level, "info");
		assert.match(
			notifications[0]?.message ?? "",
			/premind pruned 401 closed sessions and 17 reminder batches\./,
		);
	});

	test("active checkout and subscription commands and tools target the current session", async () => {
		const mock = createMockPi();
		const client = createClient();
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/recovered" }),
		})(mock.pi as never);

		const setActiveCheckout = mock.commands.get("premind:set-active-checkout");
		const subscribe = mock.commands.get("premind:subscribe");
		const unsubscribe = mock.commands.get("premind:unsubscribe");
		const setActiveCheckoutTool = mock.tools.get("premind_set_active_checkout");
		const subscribeTool = mock.tools.get("premind_subscribe");
		const unsubscribeTool = mock.tools.get("premind_unsubscribe");
		assert.ok(setActiveCheckout);
		assert.ok(subscribe);
		assert.ok(unsubscribe);
		assert.ok(setActiveCheckoutTool);
		assert.ok(subscribeTool);
		assert.ok(unsubscribeTool);

		const ctx = createCommandContext(notifications);
		await setActiveCheckout.handler("/tmp/other-worktree", ctx);
		await subscribe.handler("42 owner/repo", ctx);
		await unsubscribe.handler("42 owner/repo", ctx);
		await setActiveCheckoutTool.execute(
			"tool-call-1",
			{ path: "/tmp/tool-worktree" },
			undefined,
			undefined,
			ctx,
		);
		const subscribeResult = await subscribeTool.execute(
			"tool-call-2",
			{ prNumber: 13, writePolicy: "user-authorized" },
			undefined,
			undefined,
			ctx,
		);
		await unsubscribeTool.execute(
			"tool-call-3",
			{ prNumber: 13 },
			undefined,
			undefined,
			ctx,
		);

		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/recovered",
			"activateWorktree:/tmp/session.jsonl:/tmp/other-worktree",
			"subscribe:/tmp/session.jsonl:owner/repo:42:inferred",
			"unsubscribe:/tmp/session.jsonl:owner/repo:42",
			"activateWorktree:/tmp/session.jsonl:/tmp/tool-worktree",
			"subscribe:/tmp/session.jsonl:default:13:user-authorized",
			"unsubscribe:/tmp/session.jsonl:default:13",
		]);
		assert.equal(subscribeResult.content[0]?.text, formatSubscriptionConfirmation("active worktree#13", "user-authorized"));
		assert.deepEqual(
			notifications.map((notification) => notification.message),
			[
				"premind set active checkout /tmp/other-worktree.",
				"Subscribed to owner/repo#42 for CI and review updates. Current Premind policy: observe-only. Notifications alone do not authorize edits or replies; follow the user-assigned task and repository policy.",
				"premind unsubscribed from owner/repo#42.",
			],
		);
	});

	for (const [effective, requested] of [
		["observe-only", undefined],
		["owned-active", undefined],
		["user-authorized", undefined],
		[undefined, undefined],
		["observe-only", "user-authorized"],
		["user-authorized", "observe-only"],
		[undefined, "user-authorized"],
	] as const) {
		test(`subscribe reports returned ${effective ?? "unreported"} policy with requested ${requested ?? "omitted"}`, async () => {
			const mock = createMockPi();
			const client = createClient({ subscriptionResult: effective ? { writePolicy: effective } : {} });
			const notifications: Array<{ message: string; level: string }> = [];
			createPremindPiExtension({
				createDaemonClient: () => client.client,
				config: { statusPollIntervalMs: 0 },
				detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
			})(mock.pi as never);
			const ctx = createCommandContext(notifications);
			await mock.commands.get("premind:subscribe")!.handler("42 owner/repo", ctx);
			assert.equal(notifications[0]?.message, formatSubscriptionConfirmation("owner/repo#42", effective));
			const result = await mock.tools.get("premind_subscribe")!.execute(
				"subscribe", { prNumber: 42, repo: "owner/repo", ...(requested ? { writePolicy: requested } : {}) },
				undefined, undefined, ctx,
			);
			assert.equal(result.content[0]?.text, formatSubscriptionConfirmation("owner/repo#42", effective));
			assert.equal(client.operations.at(-1), `subscribe:/tmp/session.jsonl:owner/repo:42:${requested ?? "inferred"}`);
		});
	}

	test("pause and resume control only the current session's delivery", async () => {
		const mock = createMockPi();
		const client = createClient();
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const pause = mock.commands.get("premind:pause");
		const resume = mock.commands.get("premind:resume");
		const pauseTool = mock.tools.get("premind_pause");
		const resumeTool = mock.tools.get("premind_resume");
		assert.ok(pause);
		assert.ok(resume);
		assert.ok(pauseTool);
		assert.ok(resumeTool);
		assert.match(pauseTool.description ?? "", /not the global disable tool/);
		assert.match(resumeTool.description ?? "", /not the global enable tool/);

		const ctx = createCommandContext(notifications);
		await pause.handler("", ctx);
		await pause.handler("", ctx);
		await resume.handler("", ctx);
		const paused = await pauseTool.execute("tool-1", {}, undefined, undefined, ctx);
		const resumed = await resumeTool.execute("tool-2", {}, undefined, undefined, ctx);

		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/pi",
			"pauseSession:/tmp/session.jsonl",
			"pauseSession:/tmp/session.jsonl",
			"resumeSession:/tmp/session.jsonl",
			"pauseSession:/tmp/session.jsonl",
			"resumeSession:/tmp/session.jsonl",
		]);
		const pausedMessage = SESSION_PAUSED_MESSAGE;
		const resumedMessage = SESSION_RESUMED_MESSAGE;
		assert.deepEqual(
			notifications.map(({ message }) => message),
			[pausedMessage, pausedMessage, resumedMessage],
		);
		assert.equal(paused.content[0]?.text, pausedMessage);
		assert.equal(resumed.content[0]?.text, resumedMessage);
	});

	test("/premind:deliver explains that a paused session withholds reminders", async () => {
		const mock = createMockPi();
		const client = createClient({
			statusResult: {
				...status,
				sessions: [
					{ ...status.sessions[0], sessionId: "/tmp/session.jsonl", status: "paused" },
				],
			},
		});
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/pi" }),
		})(mock.pi as never);

		const ctx = createCommandContext(notifications);
		await mock.commands.get("premind:pause")?.handler("", ctx);
		await mock.commands.get("premind:deliver")?.handler("", ctx);

		assert.deepEqual(mock.sentMessages, []);
		assert.equal(
			notifications.at(-1)?.message,
			SESSION_PAUSED_DELIVERY_MESSAGE,
		);
	});

	test("set active checkout attaches a pre-existing Pi session", async () => {
		const mock = createMockPi();
		const client = createClient();
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
			detectGit: async () => ({ repo: "owner/repo", branch: "feature/recovered" }),
		})(mock.pi as never);

		const tool = mock.tools.get("premind_set_active_checkout");
		assert.ok(tool);
		await tool.execute(
			"tool-call-1",
			{ path: "/tmp/recovered-worktree" },
			undefined,
			undefined,
			createCommandContext(),
		);

		assert.deepEqual(client.operations, [
			"registerClient:/tmp/project:pi-extension",
			"registerSession:/tmp/session.jsonl:owner/repo:feature/recovered",
			"activateWorktree:/tmp/session.jsonl:/tmp/recovered-worktree",
		]);
	});

	test("/premind:deliver reports when there is no pending reminder", async () => {
		const mock = createMockPi();
		const client = createClient();
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const command = mock.commands.get("premind:deliver");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		assert.deepEqual(client.operations, [
			"claimReminderBundle:/tmp/session.jsonl",
		]);
		assert.deepEqual(mock.sentMessages, []);
		assert.equal(
			notifications[0]?.message,
			"premind has no pending reminders for this session.",
		);
	});

	test("/premind:flush survives a pre-host protocol-v1 status response", async () => {
		const fixture = JSON.parse(
			readFileSync(
				new URL(
					"../../shared/protocol/__fixtures__/v1/a75d55f-pre-host-debug-status.json",
					import.meta.url,
				),
				"utf8",
			),
		) as unknown;
		const mock = createMockPi();
		const client = new PremindDaemonClient({ ensureDaemon: async () => {} });
		const testClient = client as unknown as {
			requestWithRetry: (request: { type: string }) => Promise<unknown>;
		};
		testClient.requestWithRetry = async ({ type }) => {
			if (type === "claimReminderBundle") return { bundle: null };
			if (type === "debugStatus") return fixture;
			throw new Error(`unexpected request: ${type}`);
		};
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const command = mock.commands.get("premind:flush");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		assert.equal(
			notifications[0]?.message,
			"premind has no pending reminders for this session.",
		);
		assert.equal(
			notifications.some(({ message }) =>
				message.startsWith("premind flush failed"),
			),
			false,
		);
	});

	test("/premind:deliver sends a follow-up message and confirms the batch", async () => {
		const mock = createMockPi();
		const client = createClient({ pendingBatch: reminderBatch });
		const notifications: Array<{ message: string; level: string }> = [];
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const command = mock.commands.get("premind:deliver");
		assert.ok(command);
		await command.handler("", createCommandContext(notifications));

		assert.deepEqual(client.operations, [
			"claimReminderBundle:/tmp/session.jsonl",
			"ackReminderBundle:/tmp/session.jsonl:confirmed",
		]);
		assert.deepEqual(mock.sentMessages, [
			{
				message: {
					customType: "premind-reminder",
					content: reminderBatch.reminderText,
					display: true,
					details: reminderBatch,
				},
				options: { deliverAs: "followUp", triggerTurn: true },
			},
		]);
		assert.equal(
			notifications[0]?.message,
			"premind delivered 1 reminder batch.",
		);
	});
	test("premind_deliver tool uses the canonical delivery path", async () => {
		const mock = createMockPi();
		const client = createClient({ pendingBatch: reminderBatch });
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const tool = mock.tools.get("premind_deliver");
		assert.ok(tool);
		const result = await tool.execute(
			"tool-call-1",
			{},
			undefined,
			undefined,
			createCommandContext([]),
		);

		assert.equal(result.content[0]?.text, "premind delivered 1 reminder batch.");
		assert.deepEqual(client.operations, [
			"claimReminderBundle:/tmp/session.jsonl",
			"ackReminderBundle:/tmp/session.jsonl:confirmed",
		]);
	});


	test("premind_status tool returns current-session status", async () => {
		const mock = createMockPi();
		const client = createClient({ statusResult: { ...status, sessions: [{ ...status.sessions[0]!, sessionId: "/tmp/session.jsonl" }] } });
		createPremindPiExtension({
			createDaemonClient: () => client.client,
			config: { statusPollIntervalMs: 0 },
		})(mock.pi as never);

		const tool = mock.tools.get("premind_status");
		assert.ok(tool);
		const result = await tool.execute(
			"tool-call-1",
			{},
			undefined,
			undefined,
			createCommandContext(),
		);
		assert.match(result.content[0].text, /owner\/repo @ feature\/pi/);
		assert.match(result.content[0].text, /2 pending/);
	});

	test("premind_debug_status tool returns all-session diagnostics", async () => {
		const mock = createMockPi();
		const client = createClient();
		createPremindPiExtension({ createDaemonClient: () => client.client, config: { statusPollIntervalMs: 0 } })(mock.pi as never);
		const result = await mock.tools.get("premind_debug_status")!.execute("tool-1", {}, undefined, undefined, createCommandContext());
		assert.match(result.content[0].text, /premind: v\d+\.\d+\.\d+/);
	});
});
