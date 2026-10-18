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
  applyNaiSamplerSettingsPlan,
} from "./nai_sampler.js";
import {
  extractNovelAIStealthMetadata,
  parseNovelAIMetadata,
  parsePromptOnlyMetadata,
  sanitizeNaiRawMetadata,
} from "./nai_image_metadata.js";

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
  const hasSeed = document.seed !== null && document.seed !== undefined;
  const wantsModel = Boolean(selection.settings && document.model?.label);
  const wantsParameters = Boolean(selection.settings && Object.keys(parameters).length);
  const wantsSeed = Boolean(selection.seed && hasSeed);
  const wantsPrompt = Boolean(selection.prompt && typeof document.prompt === "string");
  const wantsUc = Boolean(selection.uc && typeof document.uc === "string");
  const wantsCharacters = Boolean(selection.characters && Array.isArray(document.characters));
  const models = modelTargets(host, wantsModel);
  const samplers = samplerTargets(host, wantsParameters || wantsSeed);
  const schedulers = schedulerTargets(host, wantsPrompt || wantsUc || wantsCharacters);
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
    const characters = Array.isArray(document.characters) ? document.characters : [];
    sendToSchedulers(schedulers, (scheduler) => (
      scheduler.__nai4aSchedulerReceiveSlot?.("quality", String(document.prompt || ""), "replace")
      && scheduler.__nai4aSchedulerReceiveSlot?.("negative", String(document.uc || ""), "replace")
      && scheduler.__nai4aSchedulerReceiveCharacters?.(characters, "replace")
    ));
    return "已发送全部提示词和角色";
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
