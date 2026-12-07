import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import type { SlackCoreClient } from "../api/slack-core-client.ts";
import type { App } from "../api/app.ts";
import { recordErrorInBinding, type ErrorEvent, type ErrorLog } from "../admin/error-log.ts";
import type { DeliveryStore } from "../delivery/delivery-store.ts";
import type { BlobTransferStore } from "../persistence/blob-transfer.ts";
import { MAX_BLOB_BYTES } from "../persistence/blob-transfer.ts";
import type { DurableMap } from "../persistence/durable-map.ts";
import { createNoopLeaderLease, type LeaderLease } from "../persistence/leader-lease.ts";
import type { RunStore } from "../runs/run-store.ts";
import type { TurnStream } from "../runs/turn-stream.ts";
import type { SurfaceContextRequest, SurfaceContextResult } from "../reach/reach.ts";
import type { ActorAssertion, Delivery, PendingApproval, ScopeId, TurnRequest, TurnResult } from "../types.ts";
import type { IdentityService } from "../identity/identity-service.ts";
import type { KeychainApprovals } from "../credentials/keychain-approval.ts";
import type { StagedEnvelope } from "../slack/envelope-staging.ts";
import { swallowAs } from "../util/errors.ts";
import { createRunWaiter } from "./run-wait.ts";
import type { RunHooks } from "./turn-flow.ts";

export type { RunHooks, ToolCallView } from "./turn-flow.ts";

export interface StoredApprovalView extends Omit<PendingApproval, "reason"> {
  createdAt?: number;
  reason?: string;
  sessionId?: string;
  request?: Record<string, unknown>;
}

export interface SurfaceCoreClient {
  stageBlob(bytes: Uint8Array): Promise<{ blobId: string; sizeBytes: number }>;
  readBlob(blobId: string): Promise<Buffer>;
  readFileArtifact(artifactId: string, viewerId: string): Promise<Buffer>;
  pendingContextRequests(): Promise<SurfaceContextRequest[]>;
  onContextRequest(listener: (request: SurfaceContextRequest) => void): () => void;
  fulfillContextRequest(id: string, outcome: { result?: SurfaceContextResult; error?: string }): Promise<void>;
  submitTurn(body: Omit<TurnRequest, "surface">): Promise<TurnResult>;
  waitRun(runId: string, hooks?: RunHooks): Promise<TurnResult | null>;
  activeRunForThread(threadRef: string): Promise<string | undefined>;
  stopConversation(threadRef: string, viewer: string): Promise<boolean>;
  ackRunDelivery(runId: string): Promise<void>;
  reportRunEditRef(runId: string, editRef: string): Promise<void>;
  reportRunReplyRef(runId: string, replyRef: string): Promise<void>;
  claimDeliveries(type: string, claimMs: number): Promise<Delivery[]>;
  ackDelivery(id: string, body?: { recipientThreadRef?: string; messageTs?: string }): Promise<void>;
  reportSlowDeliveryDrain(info: { durationMs: number; rows: number }): Promise<void>;
  reportDeliveryUndeliverable(id: string, reason: string): Promise<void>;
  failDelivery(id: string, reason: string): Promise<void>;
  onDeliveryEnqueued(listener: () => void): () => void;
  holdLease<T>(name: string, fn: (lost: Promise<void>) => Promise<T>): Promise<T | null>;
  stagedEnvelopes?: DurableMap<StagedEnvelope>;
  getApproval(requestId: string): Promise<StoredApprovalView | null>;
  decideAppAccess(value: string, actor: ActorAssertion, approve: boolean): Promise<string>;
  keychainApprovals?: KeychainApprovals;
}

export interface SurfaceCoreClientDeps {
  app: App;
  blobTransfer: BlobTransferStore;
  deliveries: Pick<DeliveryStore, "onEnqueue">;
  errors?: ErrorLog;
  runs: RunStore;
  turnStream: TurnStream;
  leaderLease?: LeaderLease;
  stagedEnvelopes?: DurableMap<StagedEnvelope>;
  identity: IdentityService;
  keychainApprovals?: KeychainApprovals;
  shutdown?: () => AbortSignal;
  slackCore: Pick<SlackCoreClient, "decideAppAccess" | "readFileArtifact">;
}

export function createSurfaceCoreClient(surface: string, deps: SurfaceCoreClientDeps): SurfaceCoreClient {
  const lease = deps.leaderLease ?? createNoopLeaderLease();
  const deliveryScope = `${surface}:deliveries` as ScopeId;
  const recordDeliveryError = (e: Omit<ErrorEvent, "ts" | "scopeLabel">): void =>
    recordErrorInBinding(deps.errors, { ...e, scopeLabel: deliveryScope });

  return {
    ...(deps.keychainApprovals ? { keychainApprovals: deps.keychainApprovals } : {}),
    ...(deps.stagedEnvelopes ? { stagedEnvelopes: deps.stagedEnvelopes } : {}),

    decideAppAccess: (value, actor, approve) => deps.slackCore.decideAppAccess(value, actor, approve),

    async getApproval(requestId) {
      const record = await deps.app.getApproval(requestId);
      if (!record) return null;
      return {
        requestId: record.requestId,
        ...(record.createdAt !== undefined ? { createdAt: record.createdAt } : {}),
        command: record.command,
        sessionId: record.sessionId,
        ...(record.reason !== undefined ? { reason: record.reason } : {}),
        ...(record.purpose !== undefined ? { purpose: record.purpose } : {}),
        ...(record.summary !== undefined ? { summary: record.summary } : {}),
        ...(record.summaryDetail !== undefined ? { summaryDetail: record.summaryDetail } : {}),
        ...(record.grantModes !== undefined ? { grantModes: record.grantModes } : {}),
        ...(record.kind !== undefined ? { kind: record.kind } : {}),
        ...(record.request !== undefined ? { request: record.request as unknown as Record<string, unknown> } : {}),
      };
    },

    async stageBlob(bytes) {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const info = await deps.blobTransfer.put(Readable.from([Buffer.from(bytes)]), {
        maxBytes: MAX_BLOB_BYTES,
        expectedSha256: sha256,
      });
      return { blobId: info.blobId, sizeBytes: info.sizeBytes };
    },

    async readBlob(blobId) {
      const blob = await deps.blobTransfer.open(blobId);
      if (!blob) throw new Error(`blob ${blobId} not found`);
      return buffer(blob.stream);
    },

    readFileArtifact: (artifactId, viewerId) => deps.slackCore.readFileArtifact(artifactId, viewerId),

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

    async ackRunDelivery(runId) {
      await deps.app.ackDeliveryByKey(`run:${runId}`);
    },

    async reportRunEditRef(runId, editRef) {
      if (!(await deps.app.setRunDeliveryState(runId, { editRef }))) throw new Error(`run ${runId} not found`);
    },

    async reportRunReplyRef(runId, replyRef) {
      if (!(await deps.app.setRunDeliveryState(runId, { replyRef }))) throw new Error(`run ${runId} not found`);
    },

    claimDeliveries(type, claimMs) {
      return deps.app.pendingDeliveries(type, claimMs);
    },

    async ackDelivery(id, body) {
      if (body?.recipientThreadRef) await deps.app.recordPrincipalDelivery(id, body.recipientThreadRef);
      await deps.app.ackDelivery(id, undefined, body?.messageTs);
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
        message: `delivery ${id} to ${failed.destination.type} ${failed.destination.target} was refused permanently (${reason}) — dropped, not retried`,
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
