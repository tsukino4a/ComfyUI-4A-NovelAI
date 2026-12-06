import { app } from "../../scripts/app.js";
import { api } from "../../scripts/api.js";
import { getPngMetadata, getWebpMetadata } from "../../scripts/pnginfo.js";
import {
  graphNodes,
  naiNodeClass,
  writeNaiNodeWidget,
} from "./nai_frontend_helpers.js";
import {
  NAI_SCHEDULER_NODE_CLASS,
} from "./nai_prompt_scheduler.js";
import {
  NAI_SAMPLER_NODE_CLASS,
  applyNaiSamplerRatioHint,
  applyNaiSamplerSettingsPlan,
} from "./nai_sampler.js";
import {
  buildNaiDocumentFromCardEntry,
  extractNovelAIStealthMetadata,
  parseNovelAIMetadata,
  parsePromptOnlyMetadata,
  sanitizeNaiRawMetadata,
} from "./nai_image_metadata.js";
import { fetchImageFile } from "./nai_image_drop.js";

export const NAI_MODEL_NODE_CLASS = "NovelAI4AModel";

function isClass(node, nodeClass) {
  return naiNodeClass(node) === nodeClass;
}

export function naiSchedulerNodes(graph) {
  return graphNodes(graph).filter((node) => isClass(node, NAI_SCHEDULER_NODE_CLASS));
}

export function naiSamplerNodes(graph) {
  return graphNodes(graph).filter((node) => isClass(node, NAI_SAMPLER_NODE_CLASS));
}

export function naiModelNodes(graph) {
  return graphNodes(graph).filter((node) => isClass(node, NAI_MODEL_NODE_CLASS));
}

/** Every NAI node of a kind receives metadata; there is no per-node targeting. */
function allTargets(nodes, label, required) {
  if (required && !nodes.length) throw new Error(`工作流中没有${label}`);
  return nodes;
}

function imageDimensions(file) {
  if (!(file instanceof Blob)) return Promise.resolve(null);
  const url = URL.createObjectURL(file);
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      resolve({ width: image.naturalWidth, height: image.naturalHeight });
      URL.revokeObjectURL(url);
    };
    image.onerror = () => {
      resolve(null);
      URL.revokeObjectURL(url);
    };
    image.src = url;
  });
}

export async function readNaiMetadataSnapshot(file, { requireNovelAI = false } = {}) {
  const form = new FormData();
  form.append("image", file, file?.name || "metadata-image");
  const response = await api.fetchApi("/novelai4a/image/metadata", {
    method: "POST",
    body: form,
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result?.error || `图片元数据读取失败：${response.status}`);
  const name = String(file?.name || "").toLowerCase();
  let metadata = result?.metadata || {};
  if (file?.type === "image/png" || name.endsWith(".png")) {
    metadata = { ...metadata, ...(await getPngMetadata(file)) };
  } else if (file?.type === "image/webp" || name.endsWith(".webp")) {
    metadata = { ...metadata, ...(await getWebpMetadata(file)) };
  }
  let document = parseNovelAIMetadata(metadata);
  if (!document) {
    const stealth = await extractNovelAIStealthMetadata(file);
    if (stealth) {
      metadata = { ...metadata, ...stealth };
      document = parseNovelAIMetadata(stealth);
    }
  }
  if (!document && requireNovelAI) throw new Error("仅支持 NovelAI 原图元数据");
  document ||= parsePromptOnlyMetadata(metadata);
  if (!document) throw new Error("图片中没有识别到正面或负面提示词");
  const dimensions = await imageDimensions(file);
  document = {
    ...document,
    raw_metadata: sanitizeNaiRawMetadata(metadata),
    image_dimensions: dimensions || undefined,
  };
  return { document, promptJson: JSON.stringify(document) };
}

async function convertComfyCardTextsToNai(entry) {
  if (!entry || entry.format === "txt_wildcard") return null;
  const nai = entry.nai && typeof entry.nai === "object" && !Array.isArray(entry.nai)
    ? entry.nai
    : {};
  const needsPrompt = !String(nai.content || "").trim() && Boolean(String(entry.content || "").trim());
  const needsUc = !String(nai.negative || "").trim() && Boolean(String(entry.negative || "").trim());
  if (!needsPrompt && !needsUc) return null;

  const keys = [];
  const texts = [];
  if (needsPrompt) {
    keys.push("prompt");
    texts.push(String(entry.content || ""));
  }
  if (needsUc) {
    keys.push("uc");
    texts.push(String(entry.negative || ""));
  }
  try {
    const response = await fetch("/pm4a/api/convert/anima-to-nai", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ texts }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data?.success === false || !Array.isArray(data?.results)) return null;
    const converted = {};
    keys.forEach((key, index) => {
      const value = data.results[index]?.text;
      if (typeof value === "string") converted[key] = value;
    });
    return converted;
  } catch (_) {
    return null;
  }
}

export async function readNaiLibraryCardSnapshot(cardPayload) {
  const key = String(cardPayload?.key || "").trim();
  const entryPath = String(
    cardPayload?.entryUrl || (key ? `/pm4a/api/entry?key=${encodeURIComponent(key)}` : ""),
  ).trim();
  if (!entryPath) throw new Error("卡片中没有可用的 NAI 内容");
  const entryUrl = new URL(entryPath, location.href);
  if (entryUrl.origin !== location.origin) {
    throw new Error("卡片数据读取失败：403");
  }

  const response = await fetch(entryUrl.href, { cache: "no-store" });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload?.success === false || !payload?.entry) {
    throw new Error(payload?.error || `卡片数据读取失败：${response.status}`);
  }

  const entry = payload.entry;
  const convertedTexts = await convertComfyCardTextsToNai(entry);
  let file = null;
  let dimensions = null;
  const imagePath = String(
    cardPayload?.imageUrl
    || (entry.has_image && entry.key ? `/pm4a/api/image?key=${encodeURIComponent(entry.key)}` : ""),
  ).trim();
  if (entry.has_image && imagePath) {
    try {
      const imageUrl = new URL(imagePath, location.href);
      if (imageUrl.origin === location.origin) {
        file = await fetchImageFile(imageUrl, entry.name || cardPayload?.name || "card");
        dimensions = await imageDimensions(file);
      }
    } catch (_) {
      file = null;
      dimensions = null;
    }
  }

  const document = buildNaiDocumentFromCardEntry(entry, { dimensions, convertedTexts });
  if (!document) throw new Error("卡片中没有可用的 NAI 内容");
  return { entry, file, document, promptJson: JSON.stringify(document) };
}

function schedulerTargets(host, required = true) {
  return allTargets(naiSchedulerNodes(host?.graph || app.graph), " NAI 提示词调度器", required);
}

function samplerTargets(host, required = true) {
  return allTargets(naiSamplerNodes(host?.graph || app.graph), " NAI 采样器", required);
}

function modelTargets(host, required = true) {
  return allTargets(naiModelNodes(host?.graph || app.graph), " NAI 模型加载器", required);
}

function sendToSchedulers(schedulers, receive) {
  for (const scheduler of schedulers) {
    if (!receive(scheduler)) throw new Error("NAI 提示词调度器尚未准备好");
  }
}

function samplingParameters(parameters) {
  const result = {};
  for (const key of ["steps", "cfg", "sampler", "scheduler", "cfg_rescale"]) {
    if (Object.prototype.hasOwnProperty.call(parameters || {}, key)) result[key] = parameters[key];
  }
  return result;
}

export function applyNaiMetadata(host, document, selection = {}) {
  if (!document || typeof document !== "object") throw new Error("元数据内容无效");
  if (selection.require_novelai && document.source_type !== "novelai") {
    throw new Error("仅支持 NovelAI 原图元数据");
  }
  const parameters = samplingParameters(document.parameters || {});
  const ratioHint = document.ratio_hint
    && Number(document.ratio_hint.width) > 0
    && Number(document.ratio_hint.height) > 0
    ? {
      width: Math.trunc(Number(document.ratio_hint.width)),
      height: Math.trunc(Number(document.ratio_hint.height)),
    }
    : null;
  const hasSeed = document.seed !== null && document.seed !== undefined;
  const wantsModel = Boolean(selection.settings && document.model?.label);
  const wantsParameters = Boolean(selection.settings && Object.keys(parameters).length);
  const wantsRatio = Boolean(selection.settings && ratioHint);
  const wantsSeed = Boolean(selection.seed && hasSeed);
  const wantsPrompt = Boolean(selection.prompt && typeof document.prompt === "string");
  const wantsUc = Boolean(selection.uc && typeof document.uc === "string");
  const wantsCharacters = Boolean(selection.characters && Array.isArray(document.characters));
  const models = modelTargets(host, wantsModel);
  const samplers = samplerTargets(host, wantsParameters || wantsSeed);
  const ratioOnlyNeedsScheduler = wantsRatio
    && !wantsModel
    && !wantsParameters
    && !wantsSeed
    && !wantsPrompt
    && !wantsUc
    && !wantsCharacters;
  const schedulers = schedulerTargets(
    host,
    wantsPrompt || wantsUc || wantsCharacters || ratioOnlyNeedsScheduler,
  );
  const applied = [];
  if (wantsModel) {
    for (const model of models) {
      const widget = model.widgets?.find((entry) => entry?.name === "model");
      if (!widget) throw new Error("NAI 模型加载器尚未准备好");
      writeNaiNodeWidget(model, widget, document.model.label, { callback: true });
    }
    applied.push("模型");
  }
  if (wantsParameters) {
    const updated = samplers.some(
      (sampler) => applyNaiSamplerSettingsPlan(sampler, { parameters }).updated.length,
    );
    if (updated) applied.push("生成参数");
  }
  if (wantsRatio && schedulers.length) {
    const updated = schedulers.some(
      (scheduler) => Boolean(applyNaiSamplerRatioHint?.(scheduler, { ratio_hint: ratioHint })),
    );
    if (updated) applied.push("分辨率");
  }
  if (wantsSeed) {
    for (const sampler of samplers) {
      const widget = sampler.widgets?.find((entry) => entry?.name === "seed");
      if (!widget) throw new Error("NAI 采样器没有 Seed 组件");
      writeNaiNodeWidget(sampler, widget, document.seed, { callback: true });
    }
    applied.push("种子");
  }
  if (wantsPrompt) {
    sendToSchedulers(schedulers, (scheduler) => (
      scheduler.__nai4aSchedulerReceiveQuality?.(document.prompt, "replace")
    ));
    applied.push("正面提示词");
  }
  if (wantsUc) {
    sendToSchedulers(schedulers, (scheduler) => (
      scheduler.__nai4aSchedulerReceiveSlot?.("negative", document.uc, "replace")
    ));
    applied.push("负面提示词");
  }
  if (wantsCharacters) {
    const mode = selection.append_characters ? "append" : "replace";
    sendToSchedulers(schedulers, (scheduler) => (
      scheduler.__nai4aSchedulerReceiveCharacters?.(document.characters, mode)
    ));
    applied.push(selection.append_characters ? "追加角色" : "角色");
  }
  host?.graph?.change?.();
  return { applied };
}

export function sendAllNaiPrompts(host, document) {
  const schedulers = schedulerTargets(host);
  if (document?.source_type === "novelai") {
    const hasPrompt = typeof document.prompt === "string";
    const hasUc = typeof document.uc === "string";
    const hasCharacters = Array.isArray(document.characters);
    sendToSchedulers(schedulers, (scheduler) => {
      if (hasPrompt && !scheduler.__nai4aSchedulerReceiveSlot?.("quality", document.prompt, "replace")) {
        return false;
      }
      if (hasUc && !scheduler.__nai4aSchedulerReceiveSlot?.("negative", document.uc, "replace")) {
        return false;
      }
      if (hasCharacters && !scheduler.__nai4aSchedulerReceiveCharacters?.(document.characters, "replace")) {
        return false;
      }
      return true;
    });
    return hasCharacters ? "已发送全部提示词和角色" : "已发送正面和负面提示词";
  }
  sendToSchedulers(schedulers, (scheduler) => {
    if (!scheduler.__nai4aSchedulerReceiveSlot?.("action", String(document?.prompt || ""), "replace")) {
      return false;
    }
    scheduler.__nai4aSchedulerReceiveSlot?.("negative", String(document?.uc || ""), "replace");
    return true;
  });
  return "已发送正面和负面提示词";
}

export function sendNaiMetadataCharacter(host, character, index) {
  sendToSchedulers(schedulerTargets(host), (scheduler) => (
    scheduler.__nai4aSchedulerReceiveCharacters?.([character], "append")
  ));
  return `已追加角色 ${Number(index) + 1}`;
}
