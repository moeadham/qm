import { randomUUID } from "node:crypto";
import { SandboxRecoveredError, type ExecResult, type SandboxHandle } from "./sandbox.ts";
import { shq } from "../util/shell.ts";
export const NONINTERACTIVE_ENV: ReadonlyArray<readonly [string, string]> = [
  ["PAGER", "cat"],
  ["GIT_PAGER", "cat"],
  ["GIT_EDITOR", "true"],
  ["GIT_TERMINAL_PROMPT", "0"],
  ["DEBIAN_FRONTEND", "noninteractive"],
  ["AWS_PAGER", ""],
];

export function nonInteractiveShellPrefix(): string {
  const exports = NONINTERACTIVE_ENV.map(([name, def]) =>
    def === "" ? `export ${name}="\${${name}-}"` : `export ${name}="\${${name}:-${def}}"`,
  ).join("; ");
  return `exec </dev/null; ${exports}; `;
}

export const PREFERRED_SHELL = `"$(command -v bash || echo sh)"`;

export const LINK_DEV_FD_IF_MISSING = "; [ -e /dev/fd/0 ] || ln -sfn /proc/self/fd /dev/fd 2>/dev/null || true";

function inPreferredShell(command: string): string {
  const id = randomUUID().replaceAll("-", "");
  const file = `/tmp/.qm-cmd-${id}`;
  return `(umask 077; cat > ${file} <<'QM_CMD_${id}'\n${command}\nQM_CMD_${id}\n) && ${PREFERRED_SHELL} ${file}; __qm_rc=$?; rm -f ${file}; (exit $__qm_rc)`;
}

const WORKSPACE_MISSING = "__QM_WORKSPACE_MISSING__";
const WORKSPACE_MISSING_CODE = 197;

export function commandScript(handle: Pick<SandboxHandle, "rootDir" | "env">, command: string): string {
  const exports = Object.entries(handle.env ?? {})
    .map(([k, v]) => `export ${k}=${shq(v)}`)
    .join("; ");
  return `${nonInteractiveShellPrefix()}${exports ? exports + "; " : ""}cd ${shq(handle.rootDir)} 2>/dev/null || { echo ${WORKSPACE_MISSING} >&2; exit ${WORKSPACE_MISSING_CODE}; }; ${inPreferredShell(command)}`;
}

export function workspacePresent(result: ExecResult): ExecResult {
  if (result.code === WORKSPACE_MISSING_CODE && result.stderr.trim().endsWith(WORKSPACE_MISSING))
    throw new SandboxRecoveredError(
      "QM: this computer's workspace is missing, either because the computer was reset since this turn set it up or because the folder was deleted. Nothing from the command ran; run it again and QM will set the workspace up afresh.",
    );
  return result;
}

export const DROPPED_PROXY_ENV = new Set([
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "all_proxy",
  "no_proxy",
  "NO_PROXY",
]);

export function forceThroughProxyEnv(
  egressProxyUrl: string,
  token: string,
  base: Record<string, string>,
): Record<string, string> {
  const u = new URL(egressProxyUrl);
  const url = `${u.protocol}//x:${token}@${u.host}`;
  const noProxy = "localhost,127.0.0.1,::1";
  return {
    ...base,
    HTTPS_PROXY: url,
    HTTP_PROXY: url,
    NO_PROXY: noProxy,
    https_proxy: url,
    http_proxy: url,
    no_proxy: noProxy,
    GIT_HTTP_PROXY_AUTHMETHOD: "basic",
    NODE_USE_ENV_PROXY: "1",
  };
}

export function proxyExportPrefix(handle: SandboxHandle): string {
  const picked = Object.entries(handle.env ?? {}).filter(([key]) => DROPPED_PROXY_ENV.has(key));
  if (!picked.length) return "";
  return picked.map(([k, v]) => `export ${k}=${shq(v)}`).join("; ") + "; ";
}
