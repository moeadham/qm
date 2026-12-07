import type { KeychainApprovalView } from "../credentials/keychain-approval.ts";
import {
  APPROVAL_ACTION_IDS,
  APPROVAL_DECISION_LABEL,
  KEYCHAIN_ACTION_IDS,
  approvalButtons,
  approvalDecision,
  keychainButtons,
  keychainCardWording,
  keychainDecision,
  type ApprovalActionId,
  type ApprovalDecision,
  type CardButton,
  type KeychainActionId,
} from "../surfaces/approval-cards.ts";
import type { StoredApprovalView } from "../surfaces/surface-core-client.ts";
import { safeClip } from "../slack/safe-cut.ts";
import { DISCORD_MESSAGE_LIMIT, type DiscordButton } from "./api.ts";

export interface DiscordCard {
  content: string;
  buttons: DiscordButton[];
}

const COMMAND_SCOPES: readonly string[] = APPROVAL_ACTION_IDS.map(approvalDecision);
const KEYCHAIN_DECISIONS: readonly string[] = KEYCHAIN_ACTION_IDS.map(keychainDecision);
const DEPLOY_DECISIONS: readonly string[] = ["approve", "decline"];

type KeychainChoice = ReturnType<typeof keychainDecision>;

export type ApprovalButton =
  | { kind: "command"; id: string; scope: ApprovalDecision }
  | { kind: "keychain"; id: string; decision: KeychainChoice }
  | { kind: "deploy"; id: string; approve: boolean };

const ID = /^[A-Za-z0-9_-]{1,80}$/;

export function parseApprovalButton(customId: string): ApprovalButton | null {
  const [prefix, kind, choice = "", id = "", ...rest] = customId.split(":");
  if (prefix !== "qm" || rest.length || !ID.test(id)) return null;
  if (kind === "cmd" && COMMAND_SCOPES.includes(choice))
    return { kind: "command", id, scope: choice as ApprovalDecision };
  if (kind === "key" && KEYCHAIN_DECISIONS.includes(choice))
    return { kind: "keychain", id, decision: choice as KeychainChoice };
  if (kind === "app" && DEPLOY_DECISIONS.includes(choice)) return { kind: "deploy", id, approve: choice === "approve" };
  return null;
}

export function escapeMarkdown(text: string): string {
  return text.replace(/[\\*_~`|<[\]]/g, "\\$&");
}

function code(text: string): string {
  return `\`${text.replaceAll("`", "ˋ")}\``;
}

function discordButton(b: CardButton, customId: string): DiscordButton {
  return { id: customId, label: b.label, style: b.style ?? "secondary" };
}

function card(lines: string[], buttons: DiscordButton[]): DiscordCard {
  return { content: safeClip(lines.join("\n"), DISCORD_MESSAGE_LIMIT), buttons };
}

function webLink(originUrl: string | undefined): string {
  return originUrl && /^https?:\/\//.test(originUrl)
    ? `[this conversation in QM](<${originUrl}>)`
    : "this conversation in QM";
}

export function commandApprovalCard(
  approval: StoredApprovalView,
  opts: { originUrl?: string; notice?: string } = {},
): DiscordCard {
  const input = approval.kind === "input";
  const lines = [
    ...(opts.notice ? [opts.notice] : []),
    input ? "🔒 **My security screen flagged part of this message. Allow it?**" : "🔒 **Approval needed.**",
  ];
  if (approval.summary) lines.push(escapeMarkdown(safeClip(approval.summary, 400)));
  if (approval.purpose) lines.push(`**Why:** ${escapeMarkdown(safeClip(approval.purpose, 400))}`);
  const flagged = `**Flagged as:** ${escapeMarkdown(safeClip(approval.reason ?? "requires approval", 200))}`;
  const command = `**Command:** ${code(approval.command)}`;
  const shown = input || [...lines, command, flagged].join("\n").length <= DISCORD_MESSAGE_LIMIT;
  if (!input)
    lines.push(
      shown
        ? command
        : `**Command:** too long to show in Discord. Open ${webLink(opts.originUrl)} on the web to review and approve it.`,
    );
  lines.push(flagged);
  return card(
    lines,
    approvalButtons(approval, shown).map((b) =>
      discordButton(b, `qm:cmd:${approvalDecision(b.actionId as ApprovalActionId)}:${b.value}`),
    ),
  );
}

export function commandDecisionText(scope: ApprovalDecision, command: string): string {
  const label = `${APPROVAL_DECISION_LABEL[scope]}${scope === "deny" ? " " : ": "}`;
  return `${label}${code(safeClip(command, DISCORD_MESSAGE_LIMIT - label.length - 4))}.`;
}

export function keychainCard(view: KeychainApprovalView): DiscordCard {
  const { pending, duration, status } = keychainCardWording(view);
  const summary = `Use your **${escapeMarkdown(safeClip(view.service, 150))}** credential in ${escapeMarkdown(
    safeClip(view.conversation, 200),
  )}${duration}.`;
  if (!pending) return card([`**${status}**`, summary], []);
  return card(
    ["🔒 **Approval needed.**", summary],
    keychainButtons(view.ask).map((b) =>
      discordButton(b, `qm:key:${keychainDecision(b.actionId as KeychainActionId)}:${b.value}`),
    ),
  );
}

export function deployAccessCard(text: string, deliveryId: string): DiscordCard {
  return card(
    [escapeMarkdown(text)],
    [
      { id: `qm:app:approve:${deliveryId}`, label: "Approve", style: "primary" },
      { id: `qm:app:decline:${deliveryId}`, label: "Decline", style: "danger" },
    ],
  );
}
