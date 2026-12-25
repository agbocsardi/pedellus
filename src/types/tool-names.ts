/**
 * Names of the host's model-facing tools, shared so policy, classifiers and channel wiring
 * do not depend on each tool's implementation module.
 */
export const CRON_TOOL_NAME = "cron";
export const DISCORD_HISTORY_TOOL_NAME = "discord_history";
export const EMAIL_TOOL_NAME = "email";
export const TELEGRAM_TOOL_NAME = "telegram";
export const APP_TOOL_NAME = "app";
export const MCP_ADMIN_TOOL_NAME = "mcp";
export const SKILL_TOOL_NAME = "skill";
export const MEMORY_TOOL_NAMES = ["memory_search", "memory_browse", "memory_read"] as const;
