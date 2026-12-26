import { EMAIL_TOOL_NAME } from "../../types/tool-names.js";
import type { EmailConfig } from "../../types/config.js";
/**
 * Model-facing host-pinned outbound `email` tool.
 *
 * - NO `to` parameter: always sends to `config.email.ownerAddress` from `config.email.smtp.from`.
 * - Accepts `{ subject, body?, path?, format?: "markdown" | "plain", compact?: boolean }` with
 *   exactly one of `body` or `path`.
 * - `path` is confined to the configured workspace via `validOutboundFilePath` / `readOutboundFile`.
 * - No `replay: "safe"`: SMTP send is an unsafe external effect and is never auto-replayed.
 * - Reports honest outcomes (delivered / rejected / failed / unknown); never leaks host paths,
 *   credentials, or raw transport errors.
 */
import { Type } from "typebox";
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
} from "@earendil-works/pi-durable";
import {
  OutboundFileRejected,
  outboundRejectionText,
  readOutboundFile,
  validOutboundFilePath,
} from "../../media/outbound.js";
import { EMAIL_LIMITS } from "./email-config.js";

import { renderOutboundEmail, sanitizeEmailSubject } from "./email-render.js";
import { createSmtpSender, type EmailSenderFactory } from "./email-transport.js";


export const EMAIL_TOOL_LIMITS = Object.freeze({
  maxBodyChars: 200_000,
  maxPathFileBytes: 2 * 1024 * 1024,
  pathChars: 1_024,
});

export interface EmailToolOptions {
  readonly config: EmailConfig;
  readonly workspace: string;
  readonly isAuthorized: (conversationId: ConversationId) => boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly createSender?: EmailSenderFactory;
}

function errorResult(text: string): { output: { type: "text"; text: string }[]; isError: true } {
  return { output: [{ type: "text", text }], isError: true };
}

export function createEmailTool(options: EmailToolOptions): { readonly extension: Extension } {
  const { config, workspace } = options;
  const senderFactory = options.createSender ?? createSmtpSender;

  const tool = defineTool({
    name: EMAIL_TOOL_NAME,
    // SMTP send is an unsafe external effect: never auto-replay an interrupted execution.
    callers: ["model", "tools"],
    description:
      "Send an email report or note to the configured owner address. There is no recipient parameter: " +
      "the host always sends from the configured sender to the owner's pinned email address. " +
      "Supply exactly one of `body` (inline text) or `path` (workspace-relative regular file). " +
      "format defaults to \"markdown\" (strips leading YAML frontmatter, renders styled HTML with a " +
      "plain-text fallback); pass compact=true for mobile-friendly compact styling, or format=\"plain\" " +
      "for plain text.",
    parameters: Type.Object({
      subject: Type.String({
        description: `Email subject line (single line, at most ${EMAIL_LIMITS.subjectMaxChars} characters).`,
      }),
      body: Type.Optional(Type.String({
        description: "Inline message body. Mutually exclusive with `path`.",
      })),
      path: Type.Optional(Type.String({
        description: "Workspace-relative path of an existing UTF-8 regular file to send as the body. Mutually exclusive with `body`.",
      })),
      format: Type.Optional(Type.Union([
        Type.Literal("markdown"),
        Type.Literal("plain"),
      ], { description: "Body rendering format. Defaults to \"markdown\"." })),
      compact: Type.Optional(Type.Boolean({
        description: "When format is \"markdown\", use compact mobile-friendly HTML styling.",
      })),
    }),
    outputLimits: { maxBytes: 16 * 1024, maxLines: 200, retain: "head" },
    async execute(args, api, context) {
      if (!options.isAuthorized(api.conversationId)) {
        return errorResult("Email delivery is not authorized in this conversation.");
      }
      if (context.abortSignal?.aborted) throw new Error("Operation aborted");

      const subject = sanitizeEmailSubject(args.subject, EMAIL_LIMITS.subjectMaxChars);
      if (subject === undefined) {
        return errorResult("subject must be a non-empty single-line string.");
      }

      const hasBody = args.body !== undefined;
      const hasPath = args.path !== undefined;
      if (hasBody === hasPath) {
        return errorResult("Supply exactly one of `body` or `path`.");
      }

      const format = args.format ?? "markdown";
      if (format !== "markdown" && format !== "plain") {
        return errorResult('format must be "markdown" or "plain".');
      }
      const compact = args.compact === true;

      let rawBody: string;
      if (hasBody) {
        if (typeof args.body !== "string" || args.body.trim() === "") {
          return errorResult("body must be a non-empty string.");
        }
        if (args.body.length > EMAIL_TOOL_LIMITS.maxBodyChars) {
          return errorResult(`body exceeds the ${EMAIL_TOOL_LIMITS.maxBodyChars}-character limit.`);
        }
        rawBody = args.body;
      } else {
        if (!validOutboundFilePath(args.path, EMAIL_TOOL_LIMITS.pathChars)) {
          return errorResult(
            "path must be a workspace-relative path inside the configured workspace; " +
            "absolute paths, `..` segments, empty segments and Windows separators are refused.",
          );
        }
        try {
          const file = await readOutboundFile({
            workspace,
            path: args.path,
            maxBytes: EMAIL_TOOL_LIMITS.maxPathFileBytes,
          });
          rawBody = file.bytes.toString("utf8");
          if (rawBody.trim() === "") {
            return errorResult("file content must be non-empty.");
          }
          if (rawBody.length > EMAIL_TOOL_LIMITS.maxBodyChars) {
            return errorResult(`file content exceeds the ${EMAIL_TOOL_LIMITS.maxBodyChars}-character limit.`);
          }
        } catch (error) {
          if (error instanceof OutboundFileRejected) {
            return errorResult(`Could not send email: ${outboundRejectionText(error.reason, { maxBytes: EMAIL_TOOL_LIMITS.maxPathFileBytes })}.`);
          }
          return errorResult("Could not send email: the workspace file could not be read.");
        }
      }

      const env = options.env ?? process.env;
      const password = Object.hasOwn(env, config.smtp.passwordEnv) ? env[config.smtp.passwordEnv] : undefined;
      if (typeof password !== "string" || password === "") {
        return errorResult("Could not send email: SMTP credential environment variable is not set.");
      }

      const rendered = renderOutboundEmail({ subject, body: rawBody, format, compact });
      const sender = senderFactory(config.smtp, password);
      try {
        const outcome = await sender.send({
          to: config.ownerAddress,
          subject: rendered.subject,
          text: rendered.text,
          ...(rendered.html === undefined ? {} : { html: rendered.html }),
        });
        if (outcome.status === "delivered") {
          return {
            output: [{
              type: "text" as const,
              text: `Email delivered to owner address (subject: ${rendered.subject}).`,
            }],
            details: { status: "delivered", format, compact },
          };
        }
        if (outcome.status === "rejected") {
          return errorResult(
            `Email was rejected by the SMTP server (outcome: rejected; not delivered).`,
          );
        }
        if (outcome.status === "failed") {
          const codeNote = outcome.responseCode === undefined ? "" : ` (SMTP ${outcome.responseCode})`;
          return errorResult(
            `Email was not accepted by the SMTP server${codeNote} (outcome: failed; not delivered).`,
          );
        }
        return errorResult(
          "Email send outcome is unknown (connection interrupted or ambiguous response). Do not blindly retry.",
        );
      } finally {
        await sender.close().catch(() => undefined);
      }
    },
  });

  return { extension: defineExtension({ name: "nanobot-email-tool", tools: [tool] }) };
}
