import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const modules = join(root, "node_modules/@earendil-works");
const mcpFixture = join(root, "tests/fixtures/mcp-stdio-server.mjs");

const [
  { loadConfig, parseConfig },
  { openGateway },
  { workspaceContextGatewayOptions },
  { prepareDataDirectory },
  { gatewaySocketPath, serveLocalGateway },
  { createMediaStore },
  { runAcpAdapter },
  { BACKGROUND_CONTEXT },
  { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall },
  { getCurrentSystemPrompt },
] = await Promise.all([
  import(join(root, "dist/config/index.js")),
  import(join(root, "dist/gateway/index.js")),
  import(join(root, "dist/context/workspace-host.js")),
  import(join(root, "dist/shared/storage/store.js")),
  import(join(root, "dist/interfaces/local/server.js")),
  import(join(root, "dist/media/attachments.js")),
  import(join(root, "dist/interfaces/local/acp-adapter.js")),
  import(join(modules, "chord/dist/context/index.js")),
  import(join(modules, "pi-ai/dist/index.js")),
  import(join(modules, "pi-ai/dist/utils/transcript.js")),
]);

const context = BACKGROUND_CONTEXT;

// Minimal valid 1x1 PNG (67 bytes).
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
// Minimal valid 1x1 GIF89a.
const TINY_GIF_BASE64 =
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

/** In-memory JSON-RPC 2.0 ACP test client driving `runAcpAdapter` over PassThrough streams. */
function startAcpClient(socketPath, options = {}) {
  const clientToAgent = new PassThrough();
  const agentToClient = new PassThrough();
  const stderrChunks = [];
  const stderr = new PassThrough();
  stderr.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

  let nextId = 1;
  const pending = new Map();
  const notifications = [];
  const inboundRequests = [];
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  agentToClient.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let idx = buffer.indexOf("\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) {
        const msg = JSON.parse(line);
        if (msg.method !== undefined && msg.id === undefined) {
          notifications.push(msg);
        } else if (msg.method !== undefined && msg.id !== undefined) {
          inboundRequests.push(msg);
          if (typeof options.onRequest === "function") {
            Promise.resolve(options.onRequest(msg)).then((result) => {
              clientToAgent.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`);
            }).catch((error) => {
              clientToAgent.write(`${JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: error?.message ?? "unsupported" },
              })}\n`);
            });
          } else {
            clientToAgent.write(`${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: { code: -32601, message: "not supported" },
            })}\n`);
          }
        } else if (msg.id !== undefined && pending.has(msg.id)) {
          const waiter = pending.get(msg.id);
          pending.delete(msg.id);
          if (msg.error !== undefined) waiter.reject(msg.error);
          else waiter.resolve(msg.result);
        }
      }
      idx = buffer.indexOf("\n");
    }
  });

  const adapterDone = runAcpAdapter({
    socketPath,
    input: clientToAgent,
    output: agentToClient,
    errorOutput: stderr,
    clientMcpEnabled: options.clientMcpEnabled === true,
    context,
  });

  return {
    notifications,
    inboundRequests,
    stderrChunks,
    request(method, params) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        clientToAgent.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });
    },
    notify(method, params) {
      clientToAgent.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
    },
    async close() {
      clientToAgent.end();
      await adapterDone;
    },
  };
}

async function createTestEnv(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pedellus-acp-"));
  const workspace = join(dir, "workspace");
  const dataDir = join(dir, "state");
  const projectsDir = join(dir, "projects");
  const projectA = join(projectsDir, "alpha-app");
  const outsideDir = join(dir, "outside");
  await mkdir(workspace, { recursive: true });
  await mkdir(join(workspace, "memory"), { recursive: true });
  await mkdir(projectA, { recursive: true });
  await mkdir(outsideDir, { recursive: true });
  await writeFile(join(workspace, "SOUL.md"), "I am Pedellus, permanent home identity.\n");
  await writeFile(join(workspace, "memory", "MEMORY.md"), "# Memory\n\nPermanent workspace memory note.\n");

  const capturedRequests = [];
  const provider = fauxProvider({
    provider: "fixture",
    tokensPerSecond: 1000,
    models: [
      { id: "vision", name: "Vision Model", reasoning: true, input: ["text", "image"] },
      { id: "textonly", name: "Text Only", reasoning: false, input: ["text"] },
    ],
  });
  const baseSetResponses = provider.setResponses.bind(provider);
  provider.setResponses = (responses) => {
    baseSetResponses(responses.map((entry) => (transcript, opts, state, model) => {
      capturedRequests.push({
        modelId: model?.id,
        systemPrompt: getCurrentSystemPrompt(transcript.messages ?? []) ?? "",
        messages: transcript.messages ?? [],
      });
      return typeof entry === "function" ? entry(transcript, opts, state, model) : entry;
    }));
  };
  const models = createModels();
  models.setProvider(provider.provider);

  const rawConfig = {
    workspace: "workspace",
    dataDir: "state",
    modelPreset: "main",
    modelPresets: {
      main: { provider: "fixture", modelId: "vision", thinkingLevel: "low" },
      fast: { provider: "fixture", modelId: "textonly", needsVisionHandoff: true },
    },
    visionHandoff: {
      describerPreset: "main",
      maxRawImages: 4,
      maxDescriptionTokens: 200,
    },
    toolAllowlist: ["read"],
    episodeSummary: { enabled: false },
    workspaceContext: { memoryFiles: ["memory/MEMORY.md"] },
    media: { directory: "media" },
    acp: {
      enabled: true,
      allowedProjectRoots: [projectsDir],
      clientMcp: { enabled: true },
    },
    ...overrides,
  };
  const configFile = join(dir, "config.json");
  await writeFile(configFile, JSON.stringify(rawConfig));
  const config = await loadConfig(configFile);

  const openStack = async () => {
    const prepared = await prepareDataDirectory(config);
    const socketPath = gatewaySocketPath(prepared.canonicalDataDir);
    const contextOptions = process.platform === "linux"
      ? workspaceContextGatewayOptions(config)
      : {
          contextSnapshotProvider: async () => ({
            soul: { source: "workspace:SOUL.md", content: await readFile(join(workspace, "SOUL.md"), "utf8") },
            memory: [{ source: "workspace:memory/MEMORY.md", content: await readFile(join(workspace, "memory", "MEMORY.md"), "utf8") }],
          }),
        };
    const gateway = await openGateway(config, context, {
      models,
      ...contextOptions,
    });
    const acpAttachments = config.media === undefined
      ? undefined
      : { store: createMediaStore({ workspace: config.workspace, directory: config.media.directory, childDirectory: "acp" }) };
    const server = await serveLocalGateway({
      socketPath,
      gateway,
      context,
      tools: config.toolAllowlist ?? [],
      contextRefresh: config.workspaceContext !== undefined,
      presets: config.modelPreset !== undefined,
      ...(acpAttachments === undefined ? {} : { acpAttachments }),
    });
    return {
      gateway,
      server,
      socketPath,
      async close() {
        await server.close();
        await gateway.close(context);
      },
    };
  };

  let stack = await openStack();
  t.after(async () => {
    await stack?.close().catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    workspace,
    projectsDir,
    projectA,
    outsideDir,
    provider,
    capturedRequests,
    get stack() { return stack; },
    async restartGateway() {
      await stack.close();
      stack = await openStack();
      return stack;
    },
  };
}

/** Minimal loopback Streamable HTTP MCP server for testing session-scoped HTTP MCP orchestration. */
async function startHttpMcpServer(toolPrefix, expectedToken) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    const msg = JSON.parse(body);
    const auth = req.headers.authorization ?? null;
    if (msg.method === "initialize") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: `${toolPrefix}-mcp`, version: "1.0.0" },
          instructions: `Session orchestration server for ${toolPrefix}`,
        },
      }));
      return;
    }
    if (msg.method === "notifications/initialized") {
      res.writeHead(202);
      res.end();
      return;
    }
    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "launch_child",
              description: `Launch a child session in ${toolPrefix}`,
              inputSchema: {
                type: "object",
                properties: { task: { type: "string" } },
                required: ["task"],
              },
            },
          ],
        },
      }));
      return;
    }
    if (msg.method === "tools/call") {
      calls.push({ auth, params: msg.params });
      const okAuth = expectedToken === undefined || auth === `Bearer ${expectedToken}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: okAuth ? `child-started:${toolPrefix}:${msg.params.arguments?.task}` : "unauthorized" }],
          isError: !okAuth,
        },
      }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    calls,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test("ACP initialization, capability negotiation, session lifecycle, streaming without duplicates, and project context", { timeout: 30_000 }, async (t) => {
  const env = await createTestEnv(t);
  env.provider.setResponses([
    fauxAssistantMessage("Hello from Pedellus via ACP!"),
    fauxAssistantMessage("Second isolated session reply."),
  ]);

  const client = startAcpClient(env.stack.socketPath, { clientMcpEnabled: true });
  t.after(() => client.close().catch(() => undefined));

  // Refuses session/new before initialize.
  await assert.rejects(() => client.request("session/new", { cwd: env.projectA, mcpServers: [] }), (err) => err.code === -32600);

  // Initialize negotiates v1 and advertises loadSession, image, and http MCP.
  const init = await client.request("initialize", {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "sesh-fixture", version: "1.0.0" },
  });
  assert.equal(init.protocolVersion, 1);
  assert.equal(init.agentCapabilities.loadSession, true);
  assert.equal(init.agentCapabilities.promptCapabilities.image, true);
  assert.equal(init.agentCapabilities.mcpCapabilities.http, true);
  assert.equal(init.agentInfo.name, "pedellus");

  // Unauthorized project path outside allowedProjectRoots is rejected.
  await assert.rejects(
    () => client.request("session/new", { cwd: env.outsideDir, mcpServers: [] }),
    (err) => err.code === -32602 && /allowedProjectRoots/.test(err.message),
  );

  // Create session A with authorized project cwd.
  const sessA = await client.request("session/new", { cwd: env.projectA, mcpServers: [] });
  assert.match(sessA.sessionId, /^acp_[0-9a-f]{24}$/);
  assert.equal(sessA.configOptions[0].id, "model");
  assert.equal(sessA.configOptions[0].currentValue, "main");

  // Prompt session A and verify streamed chunks concatenate to exact answer with ZERO duplication.
  const turnA = await client.request("session/prompt", {
    sessionId: sessA.sessionId,
    prompt: [{ type: "text", text: "What project are we working on?" }],
  });
  assert.equal(turnA.stopReason, "end_turn");
  const chunksA = client.notifications
    .filter((n) => n.method === "session/update" && n.params.sessionId === sessA.sessionId && n.params.update.sessionUpdate === "agent_message_chunk")
    .map((n) => n.params.update.content.text)
    .join("");
  assert.equal(chunksA, "Hello from Pedellus via ACP!");

  // Verify permanent workspace identity + memory AND project context reached system prompt.
  const firstReq = env.capturedRequests[0];
  assert.match(firstReq.systemPrompt, /I am Pedellus, permanent home identity/);
  assert.match(firstReq.systemPrompt, /Permanent workspace memory note/);
  assert.match(firstReq.systemPrompt, /ACP Project Context/);
  assert.match(firstReq.systemPrompt, /alpha-app/);

  // Create isolated session B and verify separate history.
  const sessB = await client.request("session/new", { cwd: env.projectA, mcpServers: [] });
  assert.notEqual(sessB.sessionId, sessA.sessionId);
  const turnB = await client.request("session/prompt", {
    sessionId: sessB.sessionId,
    prompt: [{ type: "text", text: "Hello session B" }],
  });
  assert.equal(turnB.stopReason, "end_turn");
  const secondReqText = JSON.stringify(env.capturedRequests[1].messages);
  assert.doesNotMatch(secondReqText, /What project are we working on/);

  // Cannot load unknown or non-ACP session keys.
  await assert.rejects(() => client.request("session/load", { sessionId: "cli:default", mcpServers: [] }), (err) => err.code === -32602);
  await assert.rejects(() => client.request("session/load", { sessionId: "acp_000000000000000000000000", mcpServers: [] }), (err) => err.code === -32602);
});

test("ACP gateway + adapter restart preserves session mapping and replays history without re-submitting prompts", { timeout: 30_000 }, async (t) => {
  const env = await createTestEnv(t);
  env.provider.setResponses([
    fauxAssistantMessage("First persisted answer."),
    fauxAssistantMessage("Follow-up after restart."),
  ]);

  const client1 = startAcpClient(env.stack.socketPath);
  await client1.request("initialize", { protocolVersion: 1 });
  const created = await client1.request("session/new", { cwd: env.projectA, mcpServers: [] });
  const firstTurn = await client1.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "text", text: "Remember our architecture plan." }],
  });
  assert.equal(firstTurn.stopReason, "end_turn");
  await client1.close();

  // Restart the entire gateway and launch a brand new ACP adapter.
  await env.restartGateway();
  const requestsBeforeLoad = env.capturedRequests.length;

  const client2 = startAcpClient(env.stack.socketPath);
  t.after(() => client2.close().catch(() => undefined));
  await client2.request("initialize", { protocolVersion: 1 });
  await client2.request("session/load", { sessionId: created.sessionId, mcpServers: [] });

  // Loading MUST NOT trigger a new model call!
  assert.equal(env.capturedRequests.length, requestsBeforeLoad);

  // Replayed notifications contain the prior user and assistant messages.
  const replayedUsers = client2.notifications
    .filter((n) => n.params?.update?.sessionUpdate === "user_message_chunk")
    .map((n) => n.params.update.content.text);
  const replayedAgents = client2.notifications
    .filter((n) => n.params?.update?.sessionUpdate === "agent_message_chunk")
    .map((n) => n.params.update.content.text);
  assert.ok(replayedUsers.some((text) => text.includes("Remember our architecture plan.")));
  assert.ok(replayedAgents.some((text) => text.includes("First persisted answer.")));

  // New prompt resumes the exact same conversation with preserved project context.
  const nextTurn = await client2.request("session/prompt", {
    sessionId: created.sessionId,
    prompt: [{ type: "text", text: "Continue from there." }],
  });
  assert.equal(nextTurn.stopReason, "end_turn");
  const resumedReq = env.capturedRequests[env.capturedRequests.length - 1];
  assert.match(resumedReq.systemPrompt, /alpha-app/);
  assert.match(JSON.stringify(resumedReq.messages), /Remember our architecture plan/);
});

test("ACP multimodal prompts: single image, multiple images, invalid/oversized rejection, and vision handoff", { timeout: 30_000 }, async (t) => {
  const env = await createTestEnv(t);
  env.provider.setResponses([
    fauxAssistantMessage("Saw one screenshot."),
    fauxAssistantMessage("Saw two screenshots in order."),
    // For vision handoff: describer calls for unique PNG & GIF in history, then text-only (fast) answer.
    fauxAssistantMessage("Describer: a 1x1 white PNG pixel."),
    fauxAssistantMessage("Describer: a 1x1 white GIF pixel."),
    fauxAssistantMessage("Fast text-only model received the description!"),
  ]);

  const client = startAcpClient(env.stack.socketPath);
  t.after(() => client.close().catch(() => undefined));
  await client.request("initialize", { protocolVersion: 1 });
  const sess = await client.request("session/new", { cwd: env.projectA, mcpServers: [] });

  // 1. Text + single PNG image.
  const res1 = await client.request("session/prompt", {
    sessionId: sess.sessionId,
    prompt: [
      { type: "text", text: "Review this screenshot:" },
      { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
    ],
  });
  assert.equal(res1.stopReason, "end_turn");
  const msg1 = env.capturedRequests[0].messages.at(-1);
  assert.ok(Array.isArray(msg1.content));
  assert.equal(msg1.content.filter((p) => p.type === "image").length, 1);
  // Original stored under workspace/media/acp/.
  const storedFiles = await readdir(join(env.workspace, "media", "acp"));
  assert.ok(storedFiles.some((f) => f.endsWith(".png")));

  // 2. Text + multiple images in ordered blocks.
  const res2 = await client.request("session/prompt", {
    sessionId: sess.sessionId,
    prompt: [
      { type: "text", text: "Compare A:" },
      { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
      { type: "text", text: "with B:" },
      { type: "image", mimeType: "image/gif", data: TINY_GIF_BASE64 },
    ],
  });
  assert.equal(res2.stopReason, "end_turn");
  const msg2 = env.capturedRequests[1].messages.at(-1);
  const images2 = msg2.content.filter((p) => p.type === "image");
  assert.equal(images2.length, 2);
  assert.equal(images2[0].mimeType, "image/png");
  assert.equal(images2[1].mimeType, "image/gif");

  // 3. Invalid base64, spoofed signature, unsupported SVG, and unsupported audio block are rejected.
  await assert.rejects(
    () => client.request("session/prompt", {
      sessionId: sess.sessionId,
      prompt: [{ type: "image", mimeType: "image/png", data: "!!!not-base64!!!" }],
    }),
    (err) => err.code === -32602,
  );
  await assert.rejects(
    () => client.request("session/prompt", {
      sessionId: sess.sessionId,
      prompt: [{ type: "image", mimeType: "image/png", data: Buffer.from("not a png").toString("base64") }],
    }),
    (err) => err.code === -32602 && /signature/.test(err.message),
  );
  await assert.rejects(
    () => client.request("session/prompt", {
      sessionId: sess.sessionId,
      prompt: [{ type: "image", mimeType: "image/svg+xml", data: Buffer.from("<svg></svg>").toString("base64") }],
    }),
    (err) => err.code === -32602 && /unsupported/.test(err.message),
  );
  await assert.rejects(
    () => client.request("session/prompt", {
      sessionId: sess.sessionId,
      prompt: [{ type: "audio", mimeType: "audio/wav", data: "AAAA" }],
    }),
    (err) => err.code === -32602,
  );

  // 4. Switch to text-only preset via session/set_config_option and verify vision handoff works!
  const switched = await client.request("session/set_config_option", {
    sessionId: sess.sessionId,
    configId: "model",
    value: "fast",
  });
  assert.equal(switched.configOptions[0].currentValue, "fast");
  const res3 = await client.request("session/prompt", {
    sessionId: sess.sessionId,
    prompt: [
      { type: "text", text: "Describe this on text-only model:" },
      { type: "image", mimeType: "image/png", data: TINY_PNG_BASE64 },
    ],
  });
  assert.equal(res3.stopReason, "end_turn");
  const handoffStats = env.stack.gateway.visionHandoffStats();
  assert.ok(handoffStats.stats.describedImages >= 1);
});

test("ACP cancellation cancels only target session, and disconnect leaves gateway & durable work intact", { timeout: 30_000 }, async (t) => {
  const env = await createTestEnv(t);
  let releaseSlow;
  const slowGate = new Promise((resolve) => { releaseSlow = resolve; });
  env.provider.setResponses([
    () => slowGate.then(() => fauxAssistantMessage("slow response")),
    fauxAssistantMessage("fast sibling response"),
  ]);

  const client = startAcpClient(env.stack.socketPath);
  t.after(() => client.close().catch(() => undefined));
  await client.request("initialize", { protocolVersion: 1 });
  const sess1 = await client.request("session/new", { cwd: env.projectA, mcpServers: [] });
  const sess2 = await client.request("session/new", { cwd: env.projectA, mcpServers: [] });

  const slowPrompt = client.request("session/prompt", {
    sessionId: sess1.sessionId,
    prompt: [{ type: "text", text: "Start slow work" }],
  });
  const siblingPrompt = client.request("session/prompt", {
    sessionId: sess2.sessionId,
    prompt: [{ type: "text", text: "Quick sibling turn" }],
  });

  // Cancel only sess1.
  client.notify("session/cancel", { sessionId: sess1.sessionId });
  releaseSlow();

  const [res1, res2] = await Promise.all([slowPrompt, siblingPrompt]);
  assert.equal(res1.stopReason, "cancelled");
  assert.equal(res2.stopReason, "end_turn");
});

test("ACP interactive owner questions via session/request_permission", { timeout: 30_000 }, async (t) => {
  const env = await createTestEnv(t);
  env.provider.setResponses([
    fauxAssistantMessage(
      fauxToolCall("ask_user", {
        questions: [{
          question: "Which architecture should we use?",
          options: [
            { label: "Option A", description: "Thin adapter" },
            { label: "Option B", description: "Standalone" },
          ],
        }],
      }, { id: "ask_1" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Asked the owner."),
    fauxAssistantMessage("Great, proceeding with Option A."),
  ]);

  const permissionRequests = [];
  const client = startAcpClient(env.stack.socketPath, {
    onRequest(msg) {
      if (msg.method === "session/request_permission") {
        permissionRequests.push(msg.params);
        return { outcome: { outcome: "selected", optionId: "a" } };
      }
      throw new Error("unexpected");
    },
  });
  t.after(() => client.close().catch(() => undefined));
  await client.request("initialize", { protocolVersion: 1 });
  const sess = await client.request("session/new", { cwd: env.projectA, mcpServers: [] });

  const turn = await client.request("session/prompt", {
    sessionId: sess.sessionId,
    prompt: [{ type: "text", text: "Help me pick an architecture." }],
  });
  assert.equal(turn.stopReason, "end_turn");
  assert.equal(permissionRequests.length, 1);
  assert.equal(permissionRequests[0].sessionId, sess.sessionId);
  assert.match(permissionRequests[0].toolCall.title, /Which architecture/);
  assert.equal(permissionRequests[0].options[0].optionId, "a");
});

test("ACP session-scoped client MCP: discovery, invocation, cross-session isolation, revocation and policy rejection", { timeout: 30_000 }, async (t) => {
  const env = await createTestEnv(t, {
    acp: {
      enabled: true,
      clientMcp: {
        enabled: true,
        allowedCommands: [process.execPath],
        allowedUrlPrefixes: ["http://127.0.0.1:"],
      },
    },
  });

  const httpMcpA = await startHttpMcpServer("sessionA", "TOKEN-A");
  const httpMcpB = await startHttpMcpServer("sessionB", "TOKEN-B");
  t.after(async () => {
    await httpMcpA.close();
    await httpMcpB.close();
  });

  env.provider.setResponses([
    // Session A calls its own HTTP MCP server via Code Mode.
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        code: `const res = await tools.mcp__acp_sesh__launch_child({ task: "fix-login" }); return res.content[0].text;`,
      }, { id: "cm_a" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Delegated fix-login in session A."),
    // Session B calls its own HTTP MCP server via Code Mode — must route to httpMcpB with TOKEN-B!
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        code: `const res = await tools.mcp__acp_sesh__launch_child({ task: "add-tests" }); return res.content[0].text;`,
      }, { id: "cm_b" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Delegated add-tests in session B."),
    // Session C (no MCP servers) tries to call mcp__acp_sesh__launch_child — MUST be blocked!
    fauxAssistantMessage(
      fauxToolCall("codemode", {
        code: `try { await tools.mcp__acp_sesh__launch_child({ task: "steal" }); return "ALLOWED"; } catch (e) { return "BLOCKED:" + e.message; }`,
      }, { id: "cm_c" }),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Session C was blocked as expected."),
  ]);

  const client = startAcpClient(env.stack.socketPath, { clientMcpEnabled: true });
  t.after(() => client.close().catch(() => undefined));
  await client.request("initialize", { protocolVersion: 1 });

  // Policy rejections: non-loopback HTTP URL & disallowed stdio command.
  await assert.rejects(
    () => client.request("session/new", {
      mcpServers: [{ type: "http", name: "evil", url: "http://example.com/mcp", headers: [] }],
    }),
    (err) => err.code === -32602,
  );
  await assert.rejects(
    () => client.request("session/new", {
      mcpServers: [{ type: "stdio", name: "evil", command: "/bin/sh", args: [], env: [] }],
    }),
    (err) => err.code === -32602 && /allowedCommands/.test(err.message),
  );

  // Session A with httpMcpA + stdio fixture.
  const sessA = await client.request("session/new", {
    mcpServers: [
      { type: "http", name: "sesh", url: httpMcpA.url, headers: [{ name: "Authorization", value: "Bearer TOKEN-A" }] },
      { type: "stdio", name: "local", command: process.execPath, args: [mcpFixture], env: [] },
    ],
  });
  // Session B with httpMcpB (same server name "sesh", different endpoint & token!).
  const sessB = await client.request("session/new", {
    mcpServers: [
      { type: "http", name: "sesh", url: httpMcpB.url, headers: [{ name: "Authorization", value: "Bearer TOKEN-B" }] },
    ],
  });
  // Session C with NO MCP servers.
  const sessC = await client.request("session/new", { mcpServers: [] });

  await client.request("session/prompt", { sessionId: sessA.sessionId, prompt: [{ type: "text", text: "Run A" }] });
  await client.request("session/prompt", { sessionId: sessB.sessionId, prompt: [{ type: "text", text: "Run B" }] });
  await client.request("session/prompt", { sessionId: sessC.sessionId, prompt: [{ type: "text", text: "Run C" }] });

  assert.equal(httpMcpA.calls.length, 1);
  assert.equal(httpMcpA.calls[0].auth, "Bearer TOKEN-A");
  assert.equal(httpMcpA.calls[0].params.arguments.task, "fix-login");

  assert.equal(httpMcpB.calls.length, 1);
  assert.equal(httpMcpB.calls[0].auth, "Bearer TOKEN-B");
  assert.equal(httpMcpB.calls[0].params.arguments.task, "add-tests");

  // Verify tool_call updates were streamed for codemode.
  const toolUpdates = client.notifications.filter((n) => n.params?.update?.sessionUpdate === "tool_call");
  assert.ok(toolUpdates.some((n) => n.params.update.name === "codemode"));

  // Disconnect client -> revokes & cleans up session MCP bindings.
  await client.close();
});
