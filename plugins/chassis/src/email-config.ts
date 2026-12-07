import { createTransport } from "nodemailer";
import { resendMailer, type Mailer } from "./resend.ts";

const SMTP_TIMEOUT_MS = 15_000;

type EmailTransportKind = "resend" | "smtp";

type SmtpTlsMode = "starttls" | "implicit" | "none";

interface SmtpSettings {
  host: string;
  port: number;
  username: string;
  password: string;
  tls: SmtpTlsMode;
}

export interface EmailConfig {
  emailFrom: string;
  transport: EmailTransportKind;
  resendApiKey: string;
  smtp: SmtpSettings;
}

function numberFrom(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function smtpTlsFrom(mode: string | undefined, port: string | undefined): SmtpTlsMode {
  const declared = mode?.trim();
  if (declared === "implicit" || declared === "none" || declared === "starttls") return declared;
  return port?.trim() === "465" ? "implicit" : "starttls";
}

export function readEmailConfig(env: NodeJS.ProcessEnv): EmailConfig {
  return {
    emailFrom: env.AUTH_EMAIL_FROM?.trim() ?? "",
    transport: env.AUTH_EMAIL_TRANSPORT?.trim() === "smtp" ? "smtp" : "resend",
    resendApiKey: env.RESEND_API_KEY?.trim() ?? "",
    smtp: {
      host: env.SMTP_HOST?.trim() ?? "",
      port: numberFrom(env.SMTP_PORT, 587),
      username: env.SMTP_USERNAME ?? "",
      password: env.SMTP_PASSWORD ?? "",
      tls: smtpTlsFrom(env.SMTP_TLS, env.SMTP_PORT),
    },
  };
}

export function emailConfigured(cfg: EmailConfig): boolean {
  const credentials =
    cfg.transport === "resend" ? [cfg.resendApiKey] : [cfg.smtp.host, cfg.smtp.username, cfg.smtp.password];
  return [cfg.emailFrom, ...credentials].every((value) => Boolean(value.trim()));
}

export function senderAddress(from: string): string {
  const angled = /<([^>]+)>\s*$/.exec(from.trim());
  return (angled?.[1] ?? from).trim();
}

export function validEmail(value: string): boolean {
  return value.length <= 254 && /^[^@\s,;<>"]+@[^@\s,;<>"]+\.[^@\s,;<>"]+$/.test(value);
}

function unset(value: string): boolean {
  const candidate = value.trim();
  return !candidate || /^(replace-me|placeholder|changeme|todo)$/i.test(candidate);
}

export function emailConfigProblems(cfg: EmailConfig, production: boolean): string[] {
  if (!emailConfigured(cfg)) return [];
  const problems: string[] = [];
  if (unset(cfg.emailFrom) || !validEmail(senderAddress(cfg.emailFrom)))
    problems.push('AUTH_EMAIL_FROM must be a verified sender address, optionally as "Name <sender@example.com>"');
  if (cfg.transport === "resend") {
    if (unset(cfg.resendApiKey)) problems.push("RESEND_API_KEY is required when AUTH_EMAIL_TRANSPORT is resend");
    return problems;
  }
  if (unset(cfg.smtp.host)) problems.push("SMTP_HOST is required when AUTH_EMAIL_TRANSPORT is smtp");
  if (unset(cfg.smtp.username)) problems.push("SMTP_USERNAME is required when AUTH_EMAIL_TRANSPORT is smtp");
  if (unset(cfg.smtp.password)) problems.push("SMTP_PASSWORD is required when AUTH_EMAIL_TRANSPORT is smtp");
  if (!Number.isInteger(cfg.smtp.port) || cfg.smtp.port < 1 || cfg.smtp.port > 65535)
    problems.push("SMTP_PORT must be a TCP port number");
  if (production && cfg.smtp.tls === "none")
    problems.push(
      "SMTP_TLS=none may not be used in production — SMTP credentials would cross the network in cleartext",
    );
  return problems;
}

function smtpMailer(cfg: EmailConfig): Mailer {
  const { host, port, username, password, tls } = cfg.smtp;
  const transport = createTransport({
    host,
    port,
    secure: tls === "implicit",
    requireTLS: tls === "starttls",
    ignoreTLS: tls === "none",
    auth: { user: username, pass: password },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });
  return {
    async send(message) {
      const info = await transport.sendMail({
        from: cfg.emailFrom,
        ...message,
        textEncoding: "base64",
        headers: { "Auto-Submitted": "auto-generated" },
      });
      return info.response;
    },
  };
}

export function mailerFor(cfg: EmailConfig): Mailer | null {
  if (!emailConfigured(cfg)) return null;
  return cfg.transport === "smtp" ? smtpMailer(cfg) : resendMailer(cfg.resendApiKey, cfg.emailFrom);
}
