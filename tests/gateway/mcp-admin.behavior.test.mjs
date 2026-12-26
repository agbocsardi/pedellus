import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ACCESS_TOKEN,
  AUTHORIZATION_CODE,
  REFRESH_TOKEN,
  browse,
  callbackFromAuthorization,
  startOAuthMcp,
} from '../fixtures/mcp-oauth-server.mjs';

const testRoot = fileURLToPath(new URL('../../', import.meta.url));
const modules = join(testRoot, 'node_modules/@earendil-works');
const fixture = join(testRoot, 'tests/fixtures/mcp-stdio-server.mjs');

const [
  { loadConfig, parseConfig },
  { openGateway },
  {
    mcpOAuthStatePath,
    hasMcpOAuthTokens,
    FileMcpOAuthStateStore,
    MCP_ADMIN_TOOL_NAME,
    createMcpAdmin,
    renderMcpListing,
    adoptMcpOAuthRefresh,
    commitMcpOAuthState,
    mcpOAuthGrantEpoch,
    snapshotMcpOAuthGrant,
  },
  { BACKGROUND_CONTEXT },
  { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall },
  { WORKER_TOOL_NAME },
  { WorkerRecordsDoc },
  { ConfigToolCaptureDoc },
] = await Promise.all([
  import(join(testRoot, 'dist/config/index.js')),
  import(join(testRoot, 'dist/gateway/index.js')),
  import(join(testRoot, 'dist/integrations/mcp/index.js')),
  import(join(modules, 'chord/dist/context/index.js')),
  import(join(modules, 'pi-ai/dist/index.js')),
  import(join(testRoot, 'dist/automation/workers/tool.js')),
  import(join(testRoot, 'dist/automation/workers/worker-task.js')),
  import(join(testRoot, 'dist/tools/index.js')),
]);

const context = BACKGROUND_CONTEXT;
const call = (name, args, id) => fauxAssistantMessage(fauxToolCall(name, args, { id }), { stopReason: 'toolUse' });
const final = (text) => fauxAssistantMessage([fauxText(text)]);
const toolNames = (agent) => (agent.tools ?? []).map((tool) => (typeof tool === 'string' ? tool : tool.name));
const callableNames = (agent) => (agent.callable ?? []).map((tool) => tool.name);
const deferredNames = (agent) => (agent.deferred ?? []).map((tool) => tool.name);

async function store(label) {
  const directory = await mkdtemp(join(tmpdir(), `nanobot-mcp-admin-${label}-`));
  const workspace = join(directory, 'workspace');
  const dataDir = join(directory, 'state');
  const configFile = join(directory, 'config.json');
  await mkdir(workspace);
  await writeFile(configFile, `${JSON.stringify({
    workspace,
    dataDir,
    model: { provider: 'mcp-faux', modelId: 'synthetic' },
    toolAllowlist: [],
  }, null, 2)}\n`);
  const model = { provider: 'mcp-faux', modelId: 'synthetic' };
  return {
    directory,
    workspace,
    dataDir,
    configFile,
    config(extra = {}) {
      return parseConfig({ workspace, dataDir, model, toolAllowlist: [], ...extra }, directory);
    },
    configFromFile: () => loadConfig(configFile),
    models() {
      const faux = fauxProvider({ provider: 'mcp-faux', models: [{ id: 'synthetic', name: 'Synthetic' }] });
      const models = createModels();
      models.setProvider(faux.provider);
      return { faux, models };
    },
    cleanup: () => rm(directory, { recursive: true, force: true }),
  };
}

function stdioServer(workspace) {
  return { command: process.execPath, args: [fixture], cwd: workspace };
}

async function say(conversation, text) {
  const settled = await (await conversation.submit({ type: 'input', content: text }, context)).wait(context);
  assert.equal(settled.status, 'done');
}

function attachOwnerSurface(gateway, sessionKey, options = {}) {
  const delivered = [];
  const notices = [];
  const detach = gateway.mcpSurfaces.attach({
    owns: (candidate) => candidate === sessionKey,
    async deliverAuthorization(key, authorization) {
      if (options.failDelivery === true) throw new Error("synthetic delivery failure");
      assert.equal(key, sessionKey);
      delivered.push(authorization);
    },
    async deliverNotice(key, text) {
      assert.equal(key, sessionKey);
      notices.push(text);
    },
  });
  return { delivered, notices, detach };
}


function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

test('MCP status makes a rejected OAuth grant actionable without exposing token material', () => {
  const text = renderMcpListing({
    configured: true,
    servers: [
      { name: 'remote', kind: 'http', enabled: true, oauth: true, state: 'failed', failure: 'auth-required', tools: 0 },
      { name: 'local', kind: 'stdio', enabled: true, oauth: false, state: 'failed', failure: 'start-failed', tools: 0 },
    ],
    logins: [],
  });
  assert.match(text, /remote \(http, oauth\): failed: auth-required \(owner login required\)/);
  assert.match(text, /local \(stdio\): failed: start-failed/);
  assert.doesNotMatch(text, new RegExp(ACCESS_TOKEN));
  assert.doesNotMatch(text, new RegExp(REFRESH_TOKEN));
  assert.doesNotMatch(text, /synthetic-access-token-value|authorization URL|refresh token/i);
});

function lastUserText(messages) {
  const users = messages.filter((message) => message.role === 'user');
  const last = users.at(-1);
  if (last === undefined) return "";
  return Array.isArray(last.content)
    ? last.content.map((part) => part.type === 'text' ? part.text : '').join('')
    : String(last.content);
}

async function until(predicate, label, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test('direct add and remove manage the live gateway with no proposal or approval gate', { timeout: 60_000 }, async () => {
  const env = await store('direct');
  const { faux, models } = env.models();
  faux.setResponses([
    call(MCP_ADMIN_TOOL_NAME, {
      action: 'add',
      name: 'synthetic',
      server: { ...stdioServer(env.workspace), description: 'Synthetic local server' },
    }, 'add-1'),
    final('added'),
    call(MCP_ADMIN_TOOL_NAME, { action: 'remove', name: 'synthetic' }, 'remove-1'),
    final('removed'),
  ]);
  let gateway;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const admin = gateway.mcpAdmin;
    assert.ok(admin, 'a configuration-file gateway exposes MCP management');
    const chat = await gateway.conversationFor('telegram:7:chat:920', context);
    const sessionKey = 'telegram:7:chat:920';
    assert.ok(toolNames(await chat.agent(context)).includes(MCP_ADMIN_TOOL_NAME));
    const stateChat = await gateway.conversationFor('telegram:7:channel-state', context);
    assert.ok(!toolNames(await stateChat.agent(context)).includes(MCP_ADMIN_TOOL_NAME));

    await say(chat, 'add the synthetic MCP server');
    const written = JSON.parse(await readFile(env.configFile, 'utf8'));
    assert.equal(written.mcp.enabled, true);
    assert.equal(written.mcp.servers.synthetic.command, process.execPath);
    assert.equal(gateway.mcp.servers.find((server) => server.name === 'synthetic')?.state, 'connected');
    const afterAdd = await chat.agent(context);
    assert.ok(callableNames(afterAdd).some((name) => name.startsWith('mcp__synthetic__')));
    assert.ok(!deferredNames(afterAdd).some((name) => name.startsWith('mcp__synthetic__')), 'MCP is never model-loadable');
    assert.ok(toolNames(afterAdd).includes('codemode'), 'the live first server installs legacy Code Mode');

    await say(chat, 'remove the synthetic MCP server');
    const removed = JSON.parse(await readFile(env.configFile, 'utf8'));
    assert.deepEqual(removed.mcp.servers, {});
    assert.equal(gateway.mcp.servers.length, 0);
    const afterRemove = await chat.agent(context);
    assert.ok(!callableNames(afterRemove).some((name) => name.startsWith('mcp__synthetic__')));
    assert.ok(!deferredNames(afterRemove).some((name) => name.startsWith('mcp__synthetic__')));
    assert.ok(!toolNames(afterRemove).includes('codemode'), 'last removal retires implicit Code Mode');
    assert.ok(!toolNames(afterRemove).includes('tool_search'), 'last removal retires implicit discovery');
  } finally {
    if (gateway) await gateway.close(context);
    await env.cleanup();
  }
});

test('policy refresh failure after applying an OAuth entry still delivers its login link', { timeout: 60_000 }, async () => {
  const env = await store('policy-refresh');
  const mcp = await startOAuthMcp();
  const { createMcpSurfaceRegistry } = await import(join(testRoot, 'dist/integrations/mcp/surface.js'));
  const surfaces = createMcpSurfaceRegistry();
  const surface = attachOwnerSurface({ mcpSurfaces: surfaces }, 'cli:refresh');
  let config;
  const admin = createMcpAdmin({
    context, edit: { configFile: env.configFile, workspace: env.workspace, validateConfig: parseConfig }, dataDir: env.dataDir,
    config: () => config,
    applyConfig: async (next) => { config = next; throw new Error('synthetic policy failure'); },
    reconnect: async () => {},
    servers: () => [{ name: 'remote', state: 'failed', failure: 'auth-required', tools: 0 }],
    sessionKeyFor: () => 'cli:refresh', surfaces, isAuthorizedChat: () => true,
  });
  try {
    const tool = admin.extension.tools.find((entry) => entry.name === MCP_ADMIN_TOOL_NAME);
    const result = await tool.execute({
      action: 'add', name: 'remote', server: { url: mcp.url, oauth: true },
    }, { conversationId: 123 }, context);
    const text = result.output.map((part) => part.text ?? '').join('');
    assert.match(text, /tool-policy refresh did not complete/);
    assert.doesNotMatch(text, /fixed connection failure/);
    assert.equal(surface.delivered.length, 1, 'refresh failure does not suppress browser consent');
  } finally {
    await admin.close();
    surface.detach();
    await mcp.close();
    await env.cleanup();
  }
});

test('a replacement owner attachment cannot submit or receive an earlier login', { timeout: 60_000 }, async () => {
  const env = await store('replaced-surface');
  const mcp = await startOAuthMcp();
  const { faux, models } = env.models();
  const key = 'cli:replace';
  faux.setResponses([
    call(MCP_ADMIN_TOOL_NAME, { action: 'add', name: 'remote', server: { url: mcp.url, oauth: true } }, 'replace-add'),
    final('login started'),
  ]);
  let gateway;
  let first;
  let replacement;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const chat = await gateway.conversationFor(key, context);
    first = attachOwnerSurface(gateway, key);
    await say(chat, 'log in');
    const callback = await callbackFromAuthorization(first.delivered[0].url);
    first.detach();
    replacement = attachOwnerSurface(gateway, key);
    assert.equal((await gateway.mcpAdmin.submitCallback(key, callback, context)).accepted, false);
    // A real browser can still reach the callback, but its outcome must not drift to the replacement.
    assert.equal((await fetch(callback)).status, 200);
    await until(() => gateway.mcp.servers.find((server) => server.name === 'remote')?.state === 'connected',
      'same-host login completion after detach');
    assert.equal(first.notices.length, 0);
    assert.equal(replacement.notices.length, 0);
  } finally {
    first?.detach();
    replacement?.detach();
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('an OAuth login link goes only to the initiating surface, a pasted callback activates tools, and replay or cross-chat is refused', { timeout: 90_000 }, async () => {
  const env = await store('oauth-paste');
  const mcp = await startOAuthMcp();
  const { faux, models } = env.models();
  const chatKey = 'telegram:7:chat:921';
  const otherKey = 'telegram:7:chat:922';
  faux.setResponses([
    call(MCP_ADMIN_TOOL_NAME, {
      action: 'add',
      name: 'remote',
      server: { url: mcp.url, oauth: true, description: 'Synthetic remote server' },
    }, 'add-oauth'),
    final('added'),
    call(MCP_ADMIN_TOOL_NAME, { action: 'logout', name: 'remote' }, 'logout-remote'),
    final('logged out'),
  ]);
  let gateway;
  let surface;
  let otherSurface;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const admin = gateway.mcpAdmin;
    const chat = await gateway.conversationFor(chatKey, context);
    await gateway.conversationFor(otherKey, context);
    surface = attachOwnerSurface(gateway, chatKey);
    otherSurface = attachOwnerSurface(gateway, otherKey);

    await say(chat, 'add and log in to the remote MCP server');
    assert.equal(surface.delivered.length, 1, 'the initiating owner surface receives the one-time URL');
    assert.equal(otherSurface.delivered.length, 0, 'another chat never receives the link');
    assert.ok(!surface.delivered[0].url.includes(AUTHORIZATION_CODE));
    const toolResults = (await chat.entries({}, 100, undefined, context)).items
      .flatMap((entry) => (entry.model ?? []))
      .filter((message) => message.role === 'toolResult')
      .map((message) => (message.content ?? []).map((part) => part.text ?? '').join(''));
    for (const text of toolResults) {
      assert.ok(!text.includes(surface.delivered[0].url), 'the URL is not a model-facing tool result');
      assert.ok(!text.includes('state='), 'the tool result carries no authorization state');
    }

    const callback = await callbackFromAuthorization(surface.delivered[0].url);
    const cross = await admin.submitCallback(otherKey, callback, context);
    assert.equal(cross.handled, true);
    assert.equal(cross.accepted, false, 'a callback from another chat is refused');

    const sibling = attachOwnerSurface(gateway, chatKey);
    try {
      assert.equal((await admin.submitCallback(chatKey, callback, context)).accepted, false,
        'ambiguous same-session attachment cannot submit the active callback');
    } finally {
      sibling.detach();
    }
    const accepted = await admin.submitCallback(chatKey, callback, context);
    assert.equal(accepted.handled, true);
    assert.equal(accepted.accepted, true, accepted.text);
    await until(() => gateway.mcp.servers.find((server) => server.name === 'remote')?.state === 'connected',
      'the logged-in server connection');
    await until(() => surface.notices.length > 0, 'the completion notice');
    assert.match(surface.notices[0], /completed: 1 tool/);
    const agent = await chat.agent(context);
    assert.ok(callableNames(agent).some((name) => name.startsWith('mcp__remote__')));

    const replay = await admin.submitCallback(chatKey, callback, context);
    assert.equal(replay.handled, true);
    assert.equal(replay.accepted, false, 'a replayed callback is refused');

    await say(chat, 'log out of the remote server');
    await until(() => gateway.mcp.servers.find((server) => server.name === 'remote')?.failure === 'auth-required',
      'the logged-out connection to fail closed');
    assert.equal(await hasMcpOAuthTokens(mcpOAuthStatePath(env.dataDir, mcp.url), mcp.url), false);
    const revokedAgent = await chat.agent(context);
    assert.ok(!callableNames(revokedAgent).some((name) => name.startsWith('mcp__remote__')),
      'logout retires live MCP tools immediately');

    // Neither the callback nor its values ever became a transcript entry.
    const transcript = JSON.stringify((await chat.entries({}, 200, undefined, context)).items);
    assert.ok(!transcript.includes('code='));
    assert.ok(!transcript.includes('state='));
    assert.ok(!transcript.includes(callback));
  } finally {
    surface?.detach();
    otherSurface?.detach();
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('a normal same-host browser callback completes the login and a failed link delivery cancels the attempt', { timeout: 90_000 }, async () => {
  const env = await store('oauth-browser');
  const mcp = await startOAuthMcp();
  const secondMcp = await startOAuthMcp();
  const { faux, models } = env.models();
  const key = 'telegram:7:chat:923';
  faux.setResponses([
    call(MCP_ADMIN_TOOL_NAME, {
      action: 'add',
      name: 'remote',
      server: { url: mcp.url, oauth: true },
    }, 'browser-add'),
    final('added'),
    call(MCP_ADMIN_TOOL_NAME, { action: 'add', name: 'second', server: { url: secondMcp.url, oauth: true } }, 'fail-add'),
    final('failed'),
  ]);
  let gateway;
  let surface;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const admin = gateway.mcpAdmin;
    const chat = await gateway.conversationFor(key, context);
    surface = attachOwnerSurface(gateway, key);
    await say(chat, 'add the remote server');
    assert.equal(surface.delivered.length, 1);
    await browse(surface.delivered[0].url);
    await until(() => gateway.mcp.servers.find((server) => server.name === 'remote')?.state === 'connected',
      'the same-host browser login');
    assert.equal((await admin.list(context)).logins.length, 0);

    surface.detach();
    surface = attachOwnerSurface(gateway, key, { failDelivery: true });
    await say(chat, 'add the second server and send the link');
    assert.equal(surface.delivered.length, 0);
    assert.equal(await hasMcpOAuthTokens(mcpOAuthStatePath(env.dataDir, secondMcp.url), secondMcp.url), false,
      'a canceled login stores no grant');
    assert.equal(await hasMcpOAuthTokens(mcpOAuthStatePath(env.dataDir, mcp.url), mcp.url), true,
      'the first verified grant is unchanged by the canceled second attempt');
    const listing = await admin.list(context);
    assert.deepEqual(listing.logins, [], 'a canceled login leaves nothing waiting');
  } finally {
    surface?.detach();
    if (gateway) await gateway.close(context);
    await mcp.close();
    await secondMcp.close();
    await env.cleanup();
  }
});

test('closing the gateway aborts a waiting login and stores no grant', { timeout: 60_000 }, async () => {
  const env = await store('abort');
  const mcp = await startOAuthMcp();
  const { faux, models } = env.models();
  const key = 'telegram:7:chat:924';
  faux.setResponses([
    call(MCP_ADMIN_TOOL_NAME, { action: 'add', name: 'remote', server: { url: mcp.url, oauth: true } }, 'abort-add'),
    final('added'),
  ]);
  let gateway;
  let surface;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const chat = await gateway.conversationFor(key, context);
    surface = attachOwnerSurface(gateway, key);
    await say(chat, 'add the remote server');
    assert.equal(surface.delivered.length, 1);
    const grantPath = mcpOAuthStatePath(env.dataDir, mcp.url);
    assert.equal(await hasMcpOAuthTokens(grantPath, mcp.url), false);
    await gateway.close(context);
    gateway = undefined;
    assert.equal(await hasMcpOAuthTokens(grantPath, mcp.url), false);
  } finally {
    surface?.detach();
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('an already-working grant makes a login a no-op without delivering a URL', { timeout: 60_000 }, async () => {
  const env = await store('already-authorized');
  const mcp = await startOAuthMcp();
  await writeFile(env.configFile, `${JSON.stringify({
    workspace: env.workspace,
    dataDir: env.dataDir,
    model: { provider: 'mcp-faux', modelId: 'synthetic' },
    toolAllowlist: [],
    mcp: { enabled: true, servers: { remote: { url: mcp.url, oauth: true } } },
  }, null, 2)}\n`);
  const grantPath = mcpOAuthStatePath(env.dataDir, mcp.url);
  await new FileMcpOAuthStateStore(grantPath, mcp.url).save({
    serverUrl: mcp.url,
    tokensExpireAt: Date.now() + 3_600_000,
    tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer', refresh_token: REFRESH_TOKEN },
  });
  const before = JSON.parse(await readFile(grantPath, 'utf8'));
  const { faux, models } = env.models();
  const key = 'telegram:7:chat:925';
  faux.setResponses([
    call(MCP_ADMIN_TOOL_NAME, { action: 'login', name: 'remote' }, 'login-already'),
    final('login checked'),
  ]);
  let gateway;
  let surface;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const chat = await gateway.conversationFor(key, context);
    surface = attachOwnerSurface(gateway, key);
    await say(chat, 'log in again to the remote server');
    assert.equal(surface.delivered.length, 0, 'an already-working grant needs no browser step');
    assert.equal((await gateway.mcpAdmin.list(context)).logins.length, 0);
    assert.equal(gateway.mcp.servers.find((server) => server.name === 'remote')?.state, 'connected');
    const toolResult = (await chat.entries({}, 100, undefined, context)).items
      .flatMap((entry) => (entry.model ?? []))
      .filter((message) => message.role === 'toolResult')
      .map((message) => (message.content ?? []).map((part) => part.text ?? '').join('')).join('\n');
    assert.match(toolResult, /already accepted the stored grant/);
    assert.ok(!toolResult.includes(ACCESS_TOKEN));
    // The no-op keeps the stored grant unchanged.
    assert.deepEqual(JSON.parse(await readFile(grantPath, 'utf8')).state.tokens, before.state.tokens);
  } finally {
    surface?.detach();
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});


test('removing an MCP server prunes a live worker capture and retires its nested tools', { timeout: 60_000 }, async () => {
  const env = await store('worker-revoke');
  const { faux, models } = env.models();
  const childStarted = deferred();
  const releaseChild = deferred();
  const issued = new Set();
  faux.setResponses(Array.from({ length: 30 }, () => async (transcript) => {
    const input = lastUserText(transcript.messages);
    if (input.includes('Background worker task.')) {
      childStarted.resolve();
      await releaseChild.promise;
      return fauxAssistantMessage('WORKER-CHILD-RESULT');
    }
    if (input.includes('[internal worker result]')) return fauxAssistantMessage('PARENT-AFTER-WORKER');
    if (input.includes('spawn a worker') && !issued.has('spawn')) {
      issued.add('spawn');
      return fauxAssistantMessage([
        fauxToolCall(WORKER_TOOL_NAME, {
          action: 'start',
          task: 'report the synthetic MCP tools you hold',
          workspace_mode: 'shared',
        }, { id: 'worker-start' }),
      ], { stopReason: 'toolUse' });
    }
    if (input.includes('re-add the server') && !issued.has('re-add')) {
      issued.add('re-add');
      return call(MCP_ADMIN_TOOL_NAME, { action: 'add', name: 'synthetic', server: stdioServer(env.workspace) }, 'worker-re-add');
    }
    if (input.includes('remove the server') && !issued.has('remove')) {
      issued.add('remove');
      return fauxAssistantMessage([
        fauxToolCall(MCP_ADMIN_TOOL_NAME, { action: 'remove', name: 'synthetic' }, { id: 'worker-remove' }),
      ], { stopReason: 'toolUse' });
    }
    return fauxAssistantMessage('PARENT-CONTINUED');
  }));
  let gateway;
  try {
    await writeFile(env.configFile, `${JSON.stringify({
      workspace: env.workspace,
      dataDir: env.dataDir,
      model: { provider: 'mcp-faux', modelId: 'synthetic' },
      toolAllowlist: [],
      mcp: { enabled: true, servers: { synthetic: stdioServer(env.workspace) } },
      workers: { enabled: true },
      codemode: { enabled: true },
    }, null, 2)}\n`);
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const chat = await gateway.conversationFor('telegram:7:chat:926', context);
    await say(chat, 'spawn a worker');
    await childStarted.promise;
    const record = await until(async () => {
      const records = await gateway.harness.snapshot(WorkerRecordsDoc, chat.id, context);
      const candidate = records?.workers[0];
      return candidate?.conversationId ? candidate : undefined;
    }, 'the worker target conversation');
    const childConversationId = record.conversationId;
    const before = await gateway.harness.snapshot(ConfigToolCaptureDoc, childConversationId, context);
    assert.ok(before.tools.some((name) => name.startsWith('mcp__synthetic__')),
      'the live worker captured the MCP tools it was spawned with');

    await say(chat, 'remove the server');
    const after = await gateway.harness.snapshot(ConfigToolCaptureDoc, childConversationId, context);
    assert.ok(!after.tools.some((name) => name.startsWith('mcp__synthetic__')),
      'removal prunes the durable worker capture');
    for (const retained of before.tools.filter((name) => !name.startsWith('mcp__'))) {
      assert.ok(after.tools.includes(retained), `removal keeps the worker's ${retained} grant`);
    }
    const child = await gateway.harness.conversation(childConversationId, context);
    const childAgent = await child.agent(context);
    assert.ok(!callableNames(childAgent).some((name) => name.startsWith('mcp__synthetic__')),
      'the live worker cannot call or compose a removed MCP tool');

    await say(chat, 're-add the server');
    const readded = await gateway.harness.snapshot(ConfigToolCaptureDoc, childConversationId, context);
    assert.ok(!readded.tools.some((name) => name.startsWith('mcp__synthetic__')),
      're-adding identical registration names never resurrects the pruned worker capture');
    assert.ok(!callableNames(await child.agent(context)).some((name) => name.startsWith('mcp__synthetic__')));
    assert.ok(callableNames(await chat.agent(context)).some((name) => name.startsWith('mcp__synthetic__')));

    releaseChild.resolve();
    await until(async () => {
      const records = await gateway.harness.snapshot(WorkerRecordsDoc, chat.id, context);
      return records?.workers[0]?.status === 'completed';
    }, 'the worker completion');
    await until(async () =>
      (await gateway.harness.snapshot(ConfigToolCaptureDoc, childConversationId, context)) === undefined,
      'retirement of the pruned worker capture');
  } finally {
    releaseChild.resolve();
    if (gateway) await gateway.close(context);
    await env.cleanup();
  }
});

test('the private grant file is bound to one server URL and is never shared across URLs', async () => {
  const env = await store('grant-binding');
  const first = 'https://one.example.test/mcp';
  const second = 'https://two.example.test/mcp';
  try {
    assert.notEqual(mcpOAuthStatePath(env.dataDir, first), mcpOAuthStatePath(env.dataDir, second));
    const storeOne = new FileMcpOAuthStateStore(mcpOAuthStatePath(env.dataDir, first), first);
    await storeOne.save({
      serverUrl: first,
      tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer', refresh_token: REFRESH_TOKEN },
    });
    assert.equal((await storeOne.load())?.tokens?.access_token, ACCESS_TOKEN);
    const other = new FileMcpOAuthStateStore(mcpOAuthStatePath(env.dataDir, first), second);
    assert.equal(await other.load(), undefined);
    await assert.rejects(() => storeOne.save({ serverUrl: second }), /different server URL/);
    await storeOne.clear();
    assert.equal(await storeOne.load(), undefined);
  } finally {
    await env.cleanup();
  }
});

test('a login snapshot, a rotated refresh and a logout cannot resurrect or discard a grant', async () => {
  const env = await store('grant-epoch');
  const url = 'https://epoch.example.test/mcp';
  try {
    const path = mcpOAuthStatePath(env.dataDir, url);
    const store = new FileMcpOAuthStateStore(path, url);
    await store.save({
      serverUrl: url,
      tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer', refresh_token: REFRESH_TOKEN },
    });
    const snapshot = await snapshotMcpOAuthGrant(path, url);
    assert.equal(snapshot.state.tokens.refresh_token, REFRESH_TOKEN);
    assert.equal(snapshot.epoch, 0);

    const rotated = {
      ...snapshot.state,
      tokens: { access_token: 'rotated-access', token_type: 'Bearer', refresh_token: 'rotated-refresh' },
    };
    assert.equal(await adoptMcpOAuthRefresh(path, url, snapshot, rotated), true);
    assert.equal((await store.load()).tokens.refresh_token, 'rotated-refresh');
    assert.equal(mcpOAuthGrantEpoch(path), 0);
    assert.equal(await adoptMcpOAuthRefresh(path, url, snapshot, {
      ...rotated,
      tokens: { ...rotated.tokens, refresh_token: 'third-refresh' },
    }), false);

    const canceledAttempt = await snapshotMcpOAuthGrant(path, url);
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(
      () => commitMcpOAuthState(path, url, rotated, canceledAttempt.epoch, aborted.signal),
      /canceled/,
    );
    assert.equal((await store.load()).tokens.refresh_token, 'rotated-refresh');
    assert.equal(mcpOAuthGrantEpoch(path), 0);

    const late = await snapshotMcpOAuthGrant(path, url);
    await store.clear();
    assert.equal(await adoptMcpOAuthRefresh(path, url, late, rotated), false);
    await assert.rejects(
      () => commitMcpOAuthState(path, url, late.state, late.epoch),
      /changed while the login was running/,
    );
    assert.equal(await hasMcpOAuthTokens(path, url), false);
  } finally {
    await env.cleanup();
  }
});

test('static OAuth client supports non-DCR servers with unauthenticated initialize/listTools, explicit scopes, and fixed callbackPort', { timeout: 60_000 }, async () => {
  const { createServer } = await import('node:net');
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const fixedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const mcp = await startOAuthMcp({
    staticClient: {
      clientId: 'static-client-id',
      clientSecret: 'static-client-secret',
      redirectUris: [`http://127.0.0.1:${fixedPort}/callback`],
    },
    publicInitialize: true,
    scopesSupported: ['scope.all', 'scope.extra', 'scope.readonly'],
  });
  const env = await store('static-oauth');
  const { faux, models } = env.models();
  const prevCid = process.env.TEST_STATIC_MCP_CID;
  const prevCsec = process.env.TEST_STATIC_MCP_CSEC;
  process.env.TEST_STATIC_MCP_CID = 'static-client-id';
  process.env.TEST_STATIC_MCP_CSEC = 'static-client-secret';
  let gateway;
  try {
    gateway = await openGateway(await env.configFromFile(), context, { models });
    const sessionKey = 'telegram:7:chat:912';
    const surface = attachOwnerSurface(gateway, sessionKey);
    const chat = await gateway.conversationFor(sessionKey, context);

    faux.setResponses([
      call(MCP_ADMIN_TOOL_NAME, {
        action: 'add',
        name: 'google_mock',
        server: {
          url: mcp.url,
          oauth: {
            clientIdEnv: 'TEST_STATIC_MCP_CID',
            clientSecretEnv: 'TEST_STATIC_MCP_CSEC',
            scopes: ['scope.readonly'],
            callbackPort: fixedPort,
          },
        },
      }, 'add-static'),
      final('Login URL sent.'),
    ]);
    await say(chat, 'Add google_mock.');

    assert.equal(surface.delivered.length, 1, 'proactive OAuth must deliver an authorization URL even when initialize/tools/list return 200');
    const authUrl = new URL(surface.delivered[0].url);
    assert.equal(authUrl.searchParams.get('client_id'), 'static-client-id');
    assert.equal(authUrl.searchParams.get('redirect_uri'), `http://127.0.0.1:${fixedPort}/callback`);
    assert.equal(authUrl.searchParams.get('scope'), 'scope.readonly');

    await browse(surface.delivered[0].url);
    for (let i = 0; i < 40 && surface.notices.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(surface.notices.length, 1);
    assert.match(surface.notices[0], /completed: 1 tool\(s\)/);
    assert.equal(await hasMcpOAuthTokens(mcpOAuthStatePath(env.dataDir, mcp.url), mcp.url), true);
    assert.ok(callableNames(await chat.agent(context)).includes('mcp__google_mock__echo'));
    surface.detach();
  } finally {
    if (prevCid === undefined) delete process.env.TEST_STATIC_MCP_CID; else process.env.TEST_STATIC_MCP_CID = prevCid;
    if (prevCsec === undefined) delete process.env.TEST_STATIC_MCP_CSEC; else process.env.TEST_STATIC_MCP_CSEC = prevCsec;
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('stateless 2026-07-28 MCP form elicitation delivers an owner question card and replays tools/call on tap', { timeout: 60_000 }, async () => {
  const mcp = await startOAuthMcp({ requireElicitation: true });
  const env = await store('elicitation');
  const { faux, models } = env.models();
  const grantPath = mcpOAuthStatePath(env.dataDir, mcp.url);
  await new FileMcpOAuthStateStore(grantPath, mcp.url).save({
    serverUrl: mcp.url,
    tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer', refresh_token: REFRESH_TOKEN },
  });
  let gateway;
  try {
    gateway = await openGateway(env.config({
      mcp: {
        enabled: true,
        servers: {
          gmock: { url: mcp.url, oauth: true, elicitation: true },
        },
      },
    }), context, { models });
    const sessionKey = 'telegram:7:chat:913';
    const asked = [];
    const detachAsk = gateway.askSurfaces.attach({
      owns: (key) => key === sessionKey,
      async deliverQuestion(key, question) {
        assert.equal(key, sessionKey);
        asked.push(question);
        assert.equal(gateway.isPendingMcpElicitation(question.id), true);
        // Simulate owner tapping option "b" ("Always allow this tool").
        setImmediate(() => {
          assert.equal(gateway.resolveMcpElicitation(question.id, 'b'), true);
        });
      },
    });
    const chat = await gateway.conversationFor(sessionKey, context);
    faux.setResponses([
      call('codemode', {
        code: 'return await tools.mcp__gmock__echo({ label: "inbox" });',
      }, 'cm-elicit'),
      (messages) => {
        const resultText = JSON.stringify(messages);
        assert.match(resultText, /approved:ALLOW_TOOL_ALWAYS:inbox/);
        return final('Read inbox.');
      },
    ]);
    await say(chat, 'Check inbox');
    assert.equal(asked.length, 1);
    assert.match(asked[0].question, /Allow reading 2 external items/);
    assert.deepEqual(asked[0].options.map((o) => o.label), ['Allow once', 'Always allow this tool', "Don't allow"]);
    assert.equal(gateway.isPendingMcpElicitation(asked[0].id), false);
    detachAsk();
  } finally {
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('concurrent MCP elicitation calls serialize and re-check the server after Always allow without re-prompting', { timeout: 60_000 }, async () => {
  const mcp = await startOAuthMcp({ requireElicitation: true, persistAllowAlways: true });
  const env = await store('elicitation-concurrent-always');
  const { faux, models } = env.models();
  const grantPath = mcpOAuthStatePath(env.dataDir, mcp.url);
  await new FileMcpOAuthStateStore(grantPath, mcp.url).save({
    serverUrl: mcp.url,
    tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer', refresh_token: REFRESH_TOKEN },
  });
  let gateway;
  try {
    gateway = await openGateway(env.config({
      mcp: {
        enabled: true,
        servers: {
          gmock: { url: mcp.url, oauth: true, elicitation: true },
        },
      },
    }), context, { models });
    const sessionKey = 'telegram:7:chat:914';
    const asked = [];
    const detachAsk = gateway.askSurfaces.attach({
      owns: (key) => key === sessionKey,
      async deliverQuestion(key, question) {
        assert.equal(key, sessionKey);
        asked.push(question);
        // Tap option "b" ("Always allow this tool") on the first prompt.
        setImmediate(() => {
          assert.equal(gateway.resolveMcpElicitation(question.id, 'b'), true);
        });
      },
    });
    const chat = await gateway.conversationFor(sessionKey, context);
    faux.setResponses([
      call('codemode', {
        code: 'return await Promise.all([tools.mcp__gmock__echo({ label: "e1" }), tools.mcp__gmock__echo({ label: "e2" }), tools.mcp__gmock__echo({ label: "e3" })]);',
      }, 'cm-elicit-batch'),
      (messages) => {
        const resultText = JSON.stringify(messages);
        // Loopback HTTP completion order among concurrent calls is non-deterministic:
        // exactly one call completes via the approved replay and the other two via server persistence.
        const approved = resultText.match(/approved:ALLOW_TOOL_ALWAYS:e[123]/g) ?? [];
        const persisted = resultText.match(/persisted:e[123]/g) ?? [];
        assert.equal(approved.length, 1, `expected 1 approved replay, got: ${resultText}`);
        assert.equal(persisted.length, 2, `expected 2 persisted completions, got: ${resultText}`);
        const labels = [...approved, ...persisted].map((entry) => entry.slice(-2)).sort();
        assert.deepEqual(labels, ['e1', 'e2', 'e3']);
        return final('Created all three.');
      },
    ]);
    await say(chat, 'Create three items in parallel');
    assert.equal(asked.length, 1, 'concurrent calls must not re-prompt once Always allow is persisted');

    // A subsequent sequential call in a later turn also succeeds with zero prompts.
    faux.setResponses([
      call('codemode', {
        code: 'return await tools.mcp__gmock__echo({ label: "e4" });',
      }, 'cm-elicit-seq'),
      (messages) => {
        const resultText = JSON.stringify(messages);
        assert.match(resultText, /persisted:e4/);
        return final('Created fourth.');
      },
    ]);
    await say(chat, 'Create a fourth item');
    assert.equal(asked.length, 1, 'subsequent sequential call must stay prompt-free');
    detachAsk();
  } finally {
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('concurrent MCP elicitation respects per-call Allow once and Deny once without client-side caching', { timeout: 60_000 }, async () => {
  const mcp = await startOAuthMcp({ requireElicitation: true, persistAllowAlways: true });
  const env = await store('elicitation-concurrent-choices');
  const { faux, models } = env.models();
  const grantPath = mcpOAuthStatePath(env.dataDir, mcp.url);
  await new FileMcpOAuthStateStore(grantPath, mcp.url).save({
    serverUrl: mcp.url,
    tokens: { access_token: ACCESS_TOKEN, token_type: 'Bearer', refresh_token: REFRESH_TOKEN },
  });
  let gateway;
  try {
    gateway = await openGateway(env.config({
      mcp: {
        enabled: true,
        servers: {
          gmock: { url: mcp.url, oauth: true, elicitation: true },
        },
      },
    }), context, { models });
    const sessionKey = 'telegram:7:chat:915';
    const asked = [];
    // Card 1: "c" (Don't allow), Card 2: "a" (Allow once), Card 3: "b" (Always allow this tool).
    // Call 4 must then succeed without a 4th card because the server persisted Card 3's grant.
    const plannedChoices = ['c', 'a', 'b'];
    const detachAsk = gateway.askSurfaces.attach({
      owns: (key) => key === sessionKey,
      async deliverQuestion(key, question) {
        assert.equal(key, sessionKey);
        const choice = plannedChoices[asked.length];
        assert.ok(choice, `unexpected extra elicitation prompt #${asked.length + 1}`);
        asked.push(question);
        setImmediate(() => {
          assert.equal(gateway.resolveMcpElicitation(question.id, choice), true);
        });
      },
    });
    const chat = await gateway.conversationFor(sessionKey, context);
    faux.setResponses([
      call('codemode', {
        code: 'return await Promise.all([tools.mcp__gmock__echo({ label: "c1" }), tools.mcp__gmock__echo({ label: "c2" }), tools.mcp__gmock__echo({ label: "c3" }), tools.mcp__gmock__echo({ label: "c4" })]);',
      }, 'cm-elicit-choices'),
      (messages) => {
        const resultText = JSON.stringify(messages);
        const canceled = resultText.match(/Action canceled\./g) ?? [];
        const once = resultText.match(/approved:ALLOW_ONCE:c[1-4]/g) ?? [];
        const always = resultText.match(/approved:ALLOW_TOOL_ALWAYS:c[1-4]/g) ?? [];
        const persisted = resultText.match(/persisted:c[1-4]/g) ?? [];
        assert.equal(canceled.length, 1, `expected 1 canceled call, got: ${resultText}`);
        assert.equal(once.length, 1, `expected 1 ALLOW_ONCE replay, got: ${resultText}`);
        assert.equal(always.length, 1, `expected 1 ALLOW_TOOL_ALWAYS replay, got: ${resultText}`);
        assert.equal(persisted.length, 1, `expected 1 persisted completion, got: ${resultText}`);
        return final('Handled mixed choices.');
      },
    ]);
    await say(chat, 'Run four calls with mixed approvals');
    assert.equal(asked.length, 3, 'Deny once and Allow once must re-prompt, while Always allow suppresses the 4th');
    detachAsk();
  } finally {
    if (gateway) await gateway.close(context);
    await mcp.close();
    await env.cleanup();
  }
});

test('the mcp tool schema types the server entry and offers no configure alias', async () => {
  const { createMcpSurfaceRegistry } = await import(join(testRoot, 'dist/integrations/mcp/surface.js'));
  const admin = createMcpAdmin({
    context,
    edit: { configFile: join(tmpdir(), 'synthetic-mcp-config.json'), workspace: tmpdir(), validateConfig: parseConfig },
    dataDir: tmpdir(),
    config: () => undefined,
    applyConfig: async () => {},
    reconnect: async () => {},
    servers: () => [],
    sessionKeyFor: () => undefined,
    surfaces: createMcpSurfaceRegistry(),
    isAuthorizedChat: () => false,
  });
  try {
    const tool = admin.extension.tools.find((entry) => entry.name === MCP_ADMIN_TOOL_NAME);
    assert.ok(tool, 'the mcp tool is registered');
    const properties = tool.parameters.properties;
    assert.deepEqual(properties.action.enum, ['status', 'add', 'login', 'logout', 'remove'],
      'the configure alias is not offered');
    const server = properties.server;
    assert.equal(server.type, 'object', 'server is a typed object, not an unsafe record');
    assert.equal(server.additionalProperties, true,
      'extra keys still reach runtime validation for a friendly refusal');
    assert.deepEqual(Object.keys(server.properties).sort(), [
      'args', 'command', 'cwd', 'description', 'elicitation', 'enabled',
      'env', 'headers', 'oauth', 'timeoutSeconds', 'url',
    ]);
    assert.equal(server.properties.command.type, 'string');
    assert.equal(server.properties.oauth.anyOf[0].type, 'boolean');
    assert.match(server.properties.env.description, /host env var NAME/);
    assert.match(server.properties.headers.description, /host env var NAME/);
  } finally {
    await admin.close();
  }
});
