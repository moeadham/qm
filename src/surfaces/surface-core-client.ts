import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { App } from "../api/app.ts";
import { recordErrorInBinding, type ErrorEvent, type ErrorLog } from "../admin/error-log.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { createNoopLeaderLease, type LeaderLease } from "../persistence/leader-lease.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { TurnStream } from "../runs/turn-stream.ts";
import type { SurfaceContextRequest, SurfaceContextResult } from "../reach/reach.ts";
import type { Delivery, ScopeId, TurnRequest, TurnResult } from "../types.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import type { KeychainApprovals } from "../credentials/keychain-approval.ts";
import type { StagedEnvelope } from "../slack/envelope-staging.ts";
import { swallowAs } from "../util/errors.ts";
import { createRunWaiter } from "./run-wait.ts";
import type { RunHooks } from "./turn-flow.ts";

export type { RunHooks, ToolCallView } from "./turn-flow.ts";

type ForwardedSlackMethods =
  | "stageBlob"
  | "readBlob"
  | "readFileArtifact"
  | "ackRunDelivery"
  | "reportRunEditRef"
  | "getApproval"
  | "decideAppAccess"
  | "ackDelivery";

export type StoredApprovalView = NonNullable<Awaited<ReturnType<SlackCoreClient["getApproval"]>>>;

export interface SurfaceCoreClient extends Pick<SlackCoreClient, ForwardedSlackMethods> {
  pendingContextRequests(): Promise<SurfaceContextRequest[]>;
  onContextRequest(listener: (request: SurfaceContextRequest) => void): () => void;
  fulfillContextRequest(id: string, outcome: { result?: SurfaceContextResult; error?: string }): Promise<void>;
  submitTurn(body: Omit<TurnRequest, "surface">): Promise<TurnResult>;
  waitRun(runId: string, hooks?: RunHooks): Promise<TurnResult | null>;
  activeRunForThread(threadRef: string): Promise<string | undefined>;
  stopConversation(threadRef: string, viewer: string): Promise<boolean>;
  reportRunReplyRef(runId: string, replyRef: string): Promise<void>;
  claimDeliveries(type: string, claimMs: number): Promise<Delivery[]>;
  reportSlowDeliveryDrain(info: { durationMs: number; rows: number }): Promise<void>;
  reportDeliveryUndeliverable(id: string, reason: string): Promise<void>;
  failDelivery(id: string, reason: string): Promise<void>;
  onDeliveryEnqueued(listener: () => void): () => void;
  holdLease<T>(name: string, fn: (lost: Promise<void>) => Promise<T>): Promise<T | null>;
  stagedEnvelopes?: DurableMap<StagedEnvelope>;
  keychainApprovals?: KeychainApprovals;
}

export interface SurfaceCoreClientDeps {
  app: App;
  deliveries: Pick<DeliveryStore, "onEnqueue">;
  errors?: ErrorLog;
  runs: RunStore;
  turnStream: TurnStream;
  leaderLease?: LeaderLease;
  stagedEnvelopes?: DurableMap<StagedEnvelope>;
  identity: IdentityService;
  keychainApprovals?: KeychainApprovals;
  shutdown?: () => AbortSignal;
  slackCore: Pick<SlackCoreClient, ForwardedSlackMethods>;
}

export function createSurfaceCoreClient(surface: string, deps: SurfaceCoreClientDeps): SurfaceCoreClient {
  const lease = deps.leaderLease ?? createNoopLeaderLease();
  const deliveryScope = `${surface}:deliveries` as ScopeId;
  const recordDeliveryError = (e: Omit<ErrorEvent, "ts" | "scopeLabel">): void =>
    recordErrorInBinding(deps.errors, { ...e, scopeLabel: deliveryScope });

  return {
    ...(deps.keychainApprovals ? { keychainApprovals: deps.keychainApprovals } : {}),
    ...(deps.stagedEnvelopes ? { stagedEnvelopes: deps.stagedEnvelopes } : {}),

    stageBlob: (bytes) => deps.slackCore.stageBlob(bytes),
    readBlob: (blobId) => deps.slackCore.readBlob(blobId),
    readFileArtifact: (artifactId, viewerId) => deps.slackCore.readFileArtifact(artifactId, viewerId),
    ackRunDelivery: (runId) => deps.slackCore.ackRunDelivery(runId),
    reportRunEditRef: (runId, editRef) => deps.slackCore.reportRunEditRef(runId, editRef),
    getApproval: (requestId) => deps.slackCore.getApproval(requestId),
    decideAppAccess: (value, actor, approve) => deps.slackCore.decideAppAccess(value, actor, approve),
    ackDelivery: (id, body) => deps.slackCore.ackDelivery(id, body),

    pendingContextRequests() {
      return deps.app.pendingContextRequests(surface);
    },

    onContextRequest(listener) {
      return deps.app.onContextRequestCreated((request) => {
        if (request.source === surface) listener(request);
      });
    },

    async fulfillContextRequest(id, outcome) {
      await deps.app
        .fulfillContextRequest(id, outcome)
        .catch(swallowAs(`${surface}-core-client: fulfill context request`, undefined));
    },

    submitTurn(body) {
      return deps.app.turn({ ...body, surface });
    },

    waitRun: createRunWaiter({
      runs: deps.runs,
      turnStream: deps.turnStream,
      getRun: (id) => deps.app.getRun(id),
      getRunToolItems: (id, viewer, afterSeq) => deps.app.getRunToolItems(id, viewer, afterSeq),
      runAhead: (threadRef) => deps.runs.activeForThread(threadRef),
      ...(deps.shutdown ? { shutdown: deps.shutdown } : {}),
    }),

    async activeRunForThread(threadRef) {
      return (await deps.app.activeRunForThread(threadRef))?.runId;
    },

    async stopConversation(threadRef, viewer) {
      const live = await deps.app.activeRunForThread(threadRef, viewer);
      if (!live) return false;
      return (await deps.app.signalRun(live.runId, { kind: "abort", tree: true }, viewer)).accepted;
    },

    async reportRunReplyRef(runId, replyRef) {
      if (!(await deps.app.setRunDeliveryState(runId, { replyRef }))) throw new Error(`run ${runId} not found`);
    },

    claimDeliveries(type, claimMs) {
      return deps.app.pendingDeliveries(type, claimMs);
    },

    async reportDeliveryUndeliverable(id, reason) {
      recordDeliveryError({
        category: "delivery",
        code: "delivery_undeliverable",
        message: `delivery ${id} cannot be delivered (${reason}) — retrying until the TTL expires it`,
      });
    },

    async failDelivery(id, reason) {
      const failed = await deps.app.failDelivery(id, reason);
      if (!failed) return;
      recordDeliveryError({
        category: "delivery",
        code: "delivery_failed",
        message:
          `delivery ${id} to ${failed.destination.type} ${failed.destination.target} was refused permanently (${reason}) — ` +
          `dropped, not retried${failed.destination.commandApprovalId ? `; approval ${failed.destination.commandApprovalId} never reached its requester` : ""}`,
      });
    },

    async reportSlowDeliveryDrain(info) {
      recordDeliveryError({
        category: "delivery",
        code: "delivery_drain_slow",
        message: `drain cycle took ${Math.round(info.durationMs / 1000)}s for ${info.rows} rows`,
      });
    },

    onDeliveryEnqueued(listener) {
      return deps.deliveries.onEnqueue(listener);
    },

    holdLease(name, fn) {
      return lease.hold(`${surface}:${name}`, fn);
    },
  };
}
