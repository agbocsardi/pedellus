import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels, fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";

const pkg = process.cwd();
const { openGateway } = await import(pathToFileURL(`${pkg}/dist/gateway/index.js`).href);
const { parseConfig } = await import(pathToFileURL(`${pkg}/dist/config/index.js`).href);
const {
  prepareModelImage,
  sniffImageMime,
} = await import(pathToFileURL(`${pkg}/dist/media/model-images.js`).href);
const {
  attachmentContextText,
  createMediaStore,
} = await import(pathToFileURL(`${pkg}/dist/media/attachments.js`).href);
const {
  CONTEXT_REPAIR_ENTRY_KIND,
  isMediaRejectionModelError,
  recoverMediaRejection,
} = await import(pathToFileURL(`${pkg}/dist/media/context-repair.js`).href);

const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de", "hex");
const JPEG_BYTES = Buffer.from("ffd8ffe000104a46494600010100000100010000ffd9", "hex");
const HEIC_BYTES = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from("ftypheic", "ascii"),
  Buffer.from([0x00, 0x00, 0x00, 0x00]),
  Buffer.from("mif1heic", "ascii"),
]);
const SVG_BYTES = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>', "utf8");

function buildModels(handler) {
  const provider = fauxProvider({
    provider: "fixture",
    models: [{ id: "chat", name: "Synthetic Chat", reasoning: false, input: ["text", "image"] }],
  });
  const models = createModels();
  models.setProvider(provider.provider);
  const dispatcher = (reqContext) => {
    provider.appendResponses([dispatcher]);
    return handler(reqContext);
  };
  provider.setResponses([dispatcher]);
  return models;
}

function assistantMessage(text, options = {}) {
  return fauxAssistantMessage(text, options);
}

async function tempDirs(tag) {
  const root = await mkdtemp(resolve(tmpdir(), `pedellus-${tag}-`));
  const workspace = resolve(root, "workspace");
  const dataDir = resolve(root, "data");
  await mkdir(workspace, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  return { root, workspace, dataDir };
}

function gatewayConfig(workspace, dataDir) {
  return parseConfig({
    workspace,
    dataDir,
    model: { provider: "fixture", modelId: "chat" },
    allowedModels: [{ provider: "fixture", modelId: "chat" }],
    toolAllowlist: [],
    workspaceContext: { memoryFiles: [] },
  });
}

test("sniffImageMime and prepareModelImage normalize MIME, transcode HEIC, and refuse unsupported formats", async () => {
  assert.equal(sniffImageMime(PNG_BYTES), "image/png");
  assert.equal(sniffImageMime(JPEG_BYTES), "image/jpeg");
  assert.equal(sniffImageMime(HEIC_BYTES), "image/heic");
  assert.equal(sniffImageMime(SVG_BYTES), "image/svg+xml");

  // Mismatched MIME is corrected to the real sniffed format.
  const corrected = await prepareModelImage(PNG_BYTES, "image/jpeg");
  assert.equal(corrected.ok, true);
  assert.equal(corrected.image.mimeType, "image/png");
  assert.equal(corrected.transformed, true);

  // HEIC succeeds when a transcoder produces JPEG.
  const transcoded = await prepareModelImage(HEIC_BYTES, "image/heic", {
    transcodeHeic: async () => JPEG_BYTES,
  });
  assert.equal(transcoded.ok, true);
  assert.equal(transcoded.image.mimeType, "image/jpeg");
  assert.equal(transcoded.transformed, true);

  // HEIC fails closed when transcoding is unavailable.
  const refusedHeic = await prepareModelImage(HEIC_BYTES, "image/heic", {
    transcodeHeic: async () => undefined,
  });
  assert.equal(refusedHeic.ok, false);
  assert.match(refusedHeic.reason, /image\/heic/);

  // SVG is refused even if announced as image/png.
  const refusedSvg = await prepareModelImage(SVG_BYTES, "image/png");
  assert.equal(refusedSvg.ok, false);
  assert.match(refusedSvg.reason, /image\/svg\+xml/);
});

test("media store saves HEIC with .heic extension and honest omitted-image context text", async () => {
  const { root, workspace } = await tempDirs("heic-store");
  try {
    const store = createMediaStore({ workspace });
    const stored = await store.save({
      kind: "photo",
      identity: "app:upload:heic-test",
      mimeType: "image/heic",
      originalName: "Photo.heic",
      body: (async function* () { yield HEIC_BYTES; })(),
    });
    assert.match(stored.relativePath, /\.heic$/);
    const note = attachmentContextText("App", {
      kind: "photo",
      mimeType: "image/heic",
      originalName: "Photo.heic",
      status: "stored",
      relativePath: stored.relativePath,
      bytes: stored.bytes,
      imageOmitted: "unsupported image format (image/heic)",
    });
    assert.doesNotMatch(note, /also attached as image content/);
    assert.match(note, /not attached as image content/);
    assert.match(note, /do not guess its contents/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("request guard sanitizes raw HEIC and mismatched MIME already in transcript without mutating storage", { timeout: 15_000 }, async () => {
  const { root, workspace, dataDir } = await tempDirs("request-guard");
  const seenRequests = [];
  const models = buildModels((reqContext) => {
    seenRequests.push(reqContext.messages);
    return assistantMessage("ok");
  });
  let gateway;
  try {
    gateway = await openGateway(gatewayConfig(workspace, dataDir), context, { models, agentHistory: false });
    const conversation = await gateway.conversationFor("cli:guard-test", context);
    const submission = await conversation.submit({
      type: "input",
      content: [
        { type: "text", text: "check these" },
        { type: "image", data: HEIC_BYTES.toString("base64"), mimeType: "image/heic" },
        { type: "image", data: PNG_BYTES.toString("base64"), mimeType: "image/jpeg" },
      ],
      requestId: "guard-1",
    }, context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, "done");

    assert.equal(seenRequests.length, 1);
    const userMsg = seenRequests[0].find((m) => m.role === "user");
    assert.ok(userMsg && Array.isArray(userMsg.content));
    const imagesSent = userMsg.content.filter((part) => part.type === "image");
    // HEIC fake bytes cannot decode via ffmpeg, so it is replaced with a notice; PNG keeps image with corrected MIME.
    assert.equal(imagesSent.length, 1);
    assert.equal(imagesSent[0].mimeType, "image/png");
    const textsSent = userMsg.content.filter((part) => part.type === "text").map((p) => p.text).join("\n");
    assert.match(textsSent, /could not be sent to the model/i);

    // Stored transcript entry remains untouched.
    const rawEntries = await conversation.entries({ order: "ascending" }, 20, undefined, context);
    const storedUser = rawEntries.items.find((entry) => entry.kind === "pi.user");
    const storedImages = storedUser?.model?.[0]?.content?.filter((part) => part.type === "image") ?? [];
    assert.equal(storedImages.length, 2, "original stored entry stays intact");
  } finally {
    if (gateway) await gateway.close(context);
    await rm(root, { recursive: true, force: true });
  }
});

test("recoverMediaRejection repairs a provider-rejected image via Durable ContextEdit and continues once", { timeout: 15_000 }, async () => {
  assert.equal(isMediaRejectionModelError("input_image image_url unsupported image format: unknown"), true);
  assert.equal(isMediaRejectionModelError('400: {"message":"Upstream request failed: [400] image decode error: The image format could not be determined"}'), true);
  assert.equal(isMediaRejectionModelError("429 Too Many Requests: rate limit exceeded"), false);
  assert.equal(isMediaRejectionModelError("401 Unauthorized: invalid api key"), false);
  assert.equal(isMediaRejectionModelError("insufficient_quota: billing limit reached"), false);

  const { root, workspace, dataDir } = await tempDirs("context-repair");
  let callCount = 0;
  const models = buildModels((reqContext) => {
    callCount += 1;
    const hasImage = reqContext.messages.some((m) =>
      Array.isArray(m.content) && m.content.some((part) => part.type === "image"));
    if (hasImage) {
      return assistantMessage("", {
        stopReason: "error",
        errorMessage: "400 invalid_request_error: could not process image payload",
      });
    }
    return assistantMessage("recovered cleanly");
  });
  let gateway;
  try {
    gateway = await openGateway(gatewayConfig(workspace, dataDir), context, { models, agentHistory: false });
    const conversation = await gateway.conversationFor("cli:repair-test", context);
    const submission = await conversation.submit({
      type: "input",
      content: [
        { type: "text", text: "what is in this?" },
        { type: "image", data: JPEG_BYTES.toString("base64"), mimeType: "image/jpeg" },
      ],
      requestId: "repair-1",
    }, context);
    const initial = await submission.wait(context);
    assert.equal(initial.status, "unanswered");
    assert.equal(initial.reason, "model_error");
    assert.equal(callCount, 1);

    let continuedId;
    const recovered = await recoverMediaRejection(conversation, initial, context, {
      onContinueSubmission: (id) => { continuedId = id; },
    });
    assert.ok(continuedId !== undefined);
    assert.ok(recovered !== undefined);
    assert.equal(recovered.status, "done");
    assert.equal(recovered.type, "continue");
    assert.equal(callCount, 2);

    // Verify a non-destructive nanobot.context-repair edit entry was written and user input was not duplicated.
    const entries = await conversation.entries({ order: "ascending" }, 50, undefined, context);
    const userEntries = entries.items.filter((entry) => entry.kind === "pi.user");
    const repairEntries = entries.items.filter((entry) => entry.kind === CONTEXT_REPAIR_ENTRY_KIND);
    assert.equal(userEntries.length, 1, "user message must not be duplicated");
    assert.equal(repairEntries.length, 1, "one context-repair entry should be appended");
    assert.equal(repairEntries[0].edits?.length, 1);

    // Subsequent turns stay healed because the ContextEdit is durable in the active context.
    const followUp = await conversation.submit({
      type: "input",
      content: "next question",
      requestId: "repair-2",
    }, context);
    const followSettled = await followUp.wait(context);
    assert.equal(followSettled.status, "done");
    assert.equal(callCount, 3);
  } finally {
    if (gateway) await gateway.close(context);
    await rm(root, { recursive: true, force: true });
  }
});
