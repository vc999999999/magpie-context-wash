// context-wash.middleware.js — Magpie gateway middleware
// 清理对话历史里的拒答污染与重试元讨论，让重试或换模型时上下文保持干净。
// 只做确定性历史清理与可选的单轮 retryModel 切换；不改写用户请求正文，不注入提示词，不调用外部服务（moejs 无 fetch）。

const REFUSAL_PATTERNS = [
  /\bI (?:can't|cannot|can not|won't|am unable to|am not able to)\b[^.]{0,80}\b(?:help|assist|provide|comply|do that|with that)\b/i,
  /\bI'm sorry,? but I (?:can't|cannot|won't)\b/i,
  /\bI (?:must|have to) (?:decline|refuse)\b/i,
  /\bagainst (?:my|our) (?:policy|guidelines)\b/i,
  /抱歉[，,]?(?:我)?(?:无法|不能|没法)(?:帮助|协助|提供|完成)/,
  /(?:我)?(?:无法|不能)协助(?:你|您)?(?:完成|处理)?(?:这个|该|此)?(?:请求|任务|问题)?/,
  /这(?:个|项)?(?:请求|内容)?(?:违反|不符合)(?:了)?(?:我的|我们的)?(?:政策|规定|准则)/,
];

const META_PATTERNS = [
  /(?:换|切换)(?:个|一个)?模型(?:再|重新)?(?:试|来|答)/,
  /(?:为什么|怎么)(?:又)?(?:拒绝|拒答|不回答)/,
  /\b(?:switch|change) (?:the )?model\b/i,
  /\bwhy (?:did you|do you) refuse\b/i,
  /^(?:继续|重试|再试一次|重新回答|retry|continue|try again)[。.!！\s]*$/i,
];

function resolveOptions(o) {
  const src = o && typeof o === "object" ? o : {};
  return {
    enabled: src.enabled !== false,
    level: src.level === 1 ? 1 : 2,
    foldConsecutiveUser: src.foldConsecutiveUser !== false,
    retryModel: typeof src.retryModel === "string" ? src.retryModel.trim() : "",
  };
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        if (
          part.type === "thinking" ||
          part.type === "redacted_thinking" ||
          part.thought === true ||
          part.type === "tool_use" ||
          part.type === "tool_result" ||
          part.functionCall ||
          part.functionResponse
        ) {
          return "";
        }
        if (part.type === "refusal" && typeof part.refusal === "string") return part.refusal;
        if (typeof part.text === "string") return part.text;
        if (part.type === "text" && typeof part.content === "string") return part.content;
        return "";
      })
      .filter((s) => s.length > 0)
      .join("\n");
  }
  return "";
}

function hasExplicitRefusal(item) {
  if (!item || typeof item !== "object") return false;
  if (typeof item.refusal === "string" && item.refusal.trim().length > 0) return true;
  if (Array.isArray(item.content)) {
    return item.content.some(
      (p) => p && typeof p === "object" && p.type === "refusal" && typeof p.refusal === "string" && p.refusal.trim().length > 0,
    );
  }
  return false;
}

function isRefusal(text) {
  if (!text) return false;
  // 长回复里顺带一句边界说明不算拒答轮次，避免误删正常答复
  if (text.length > 600) return false;
  return REFUSAL_PATTERNS.some((re) => re.test(text));
}

function isMeta(text) {
  if (!text || text.length > 300) return false;
  return META_PATTERNS.some((re) => re.test(text.trim()));
}

function joinText(a, b) {
  if (a && b) return `${a}\n\n${b}`;
  return a || b;
}

// Pass A: 若末尾用户请求是纯重试元指令，且它前面已有因删拒答而悬空的 user 轮次，折叠掉末尾元指令。
// Pass B: 仅在发生过删轮次的索引断口处合并相邻 user 轮次，避免破坏原本相邻的缓存前缀。
function finalizeEntries(entries, opts, lastUserIdx, hooks, initialRemoved) {
  if (entries.length === 0) return null;
  let removed = initialRemoved;

  if (opts.level >= 2 && entries.length >= 2) {
    const prev = entries[entries.length - 2];
    const last = entries[entries.length - 1];
    if (
      last.origIdx === lastUserIdx &&
      prev.origIdx + 1 < last.origIdx &&
      hooks.isUser(prev.item) &&
      hooks.isPureUserText(last.item) &&
      isMeta(hooks.userText(last.item))
    ) {
      entries.pop();
      removed += 1;
    }
  }

  let kept;
  if (opts.foldConsecutiveUser) {
    const folded = [];
    for (let i = 0; i < entries.length; i++) {
      const cur = entries[i];
      const top = folded[folded.length - 1];
      if (top && top.maxOrigIdx + 1 < cur.origIdx && hooks.isUser(top.item) && hooks.isUser(cur.item)) {
        top.item = hooks.mergeUsers(top.item, cur.item);
        top.maxOrigIdx = cur.origIdx;
      } else {
        folded.push({ item: cur.item, origIdx: cur.origIdx, maxOrigIdx: cur.origIdx });
      }
    }
    kept = folded.map((e) => e.item);
  } else {
    kept = entries.map((e) => e.item);
  }

  return { kept, removed };
}

// ---------------------------------------------------------------------------
// Chat / Anthropic Messages: body.messages
// ---------------------------------------------------------------------------

function hasAssistantToolCall(m) {
  if (!m || typeof m !== "object") return false;
  if (Array.isArray(m.tool_calls) && m.tool_calls.length > 0) return true;
  if (m.function_call) return true;
  if (Array.isArray(m.content)) {
    return m.content.some((b) => b && (b.type === "tool_use" || b.type === "server_tool_use"));
  }
  return false;
}

function isMsgRefusal(m) {
  return Boolean(
    m &&
      m.role === "assistant" &&
      !hasAssistantToolCall(m) &&
      (hasExplicitRefusal(m) || isRefusal(textOf(m.content))),
  );
}

function isPureMsgUserText(m) {
  if (!m || m.role !== "user") return false;
  if (typeof m.content === "string") return true;
  if (Array.isArray(m.content) && m.content.length > 0) {
    return m.content.every(
      (b) => typeof b === "string" || (b && typeof b === "object" && b.type === "text" && typeof b.text === "string"),
    );
  }
  return false;
}

function toMsgBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === "string" && content.length > 0) return [{ type: "text", text: content }];
  return [];
}

function mergeMessagesUser(a, b) {
  if (typeof a.content === "string" && typeof b.content === "string") {
    return { ...a, content: joinText(a.content, b.content) };
  }
  return { ...a, content: [...toMsgBlocks(a.content), ...toMsgBlocks(b.content)] };
}

function cleanMessages(messages, opts) {
  if (!messages.some(isMsgRefusal)) return null;

  const lastUserIdx = messages.map((m) => m?.role).lastIndexOf("user");
  let lastTurnRefused = false;
  for (let i = (lastUserIdx >= 0 ? lastUserIdx - 1 : messages.length - 1); i >= 0; i--) {
    if (messages[i]?.role === "assistant") {
      lastTurnRefused = isMsgRefusal(messages[i]);
      break;
    }
  }

  const drop = new Set();
  messages.forEach((m, i) => {
    if (i === lastUserIdx) return;
    if (isMsgRefusal(m)) drop.add(i);
    else if (opts.level >= 2 && isPureMsgUserText(m) && isMeta(textOf(m.content))) drop.add(i);
  });

  // 防御性工具配对：若未来扩展导致带 tool_calls / tool_use 的消息进入 drop，保护配对完整性与 lastUserIdx
  const droppedCallIds = new Set();
  const droppedUseIds = new Set();
  const useIdOwner = new Map();
  drop.forEach((i) => {
    const m = messages[i];
    if (!m || m.role !== "assistant") return;
    if (Array.isArray(m.tool_calls)) {
      m.tool_calls.forEach((tc) => {
        if (tc && tc.id) droppedCallIds.add(tc.id);
      });
    }
    if (Array.isArray(m.content)) {
      m.content.forEach((b) => {
        if (b && (b.type === "tool_use" || b.type === "server_tool_use") && b.id) {
          droppedUseIds.add(b.id);
          useIdOwner.set(b.id, i);
        }
      });
    }
  });

  const overrides = new Map();
  if (droppedCallIds.size > 0) {
    messages.forEach((m, i) => {
      if (i !== lastUserIdx && m?.role === "tool" && droppedCallIds.has(m.tool_call_id)) {
        drop.add(i);
      }
    });
  }
  if (droppedUseIds.size > 0) {
    messages.forEach((m, i) => {
      if (drop.has(i) || !Array.isArray(m?.content)) return;
      const hasOrphan = m.content.some((b) => b && b.type === "tool_result" && droppedUseIds.has(b.tool_use_id));
      if (!hasOrphan) return;
      const keptBlocks = m.content.filter((b) => !(b && b.type === "tool_result" && droppedUseIds.has(b.tool_use_id)));
      if (keptBlocks.length === 0) {
        if (i === lastUserIdx) {
          m.content.forEach((b) => {
            if (b && b.type === "tool_result" && useIdOwner.has(b.tool_use_id)) {
              drop.delete(useIdOwner.get(b.tool_use_id));
            }
          });
        } else {
          drop.add(i);
        }
      } else {
        overrides.set(i, { ...m, content: keptBlocks });
      }
    });
  }

  if (drop.size === 0 && overrides.size === 0) return null;

  const entries = [];
  for (let i = 0; i < messages.length; i++) {
    if (drop.has(i)) continue;
    entries.push({ item: overrides.has(i) ? overrides.get(i) : messages[i], origIdx: i });
  }

  const finalized = finalizeEntries(
    entries,
    opts,
    lastUserIdx,
    {
      isUser: (m) => m?.role === "user",
      isPureUserText: isPureMsgUserText,
      userText: (m) => textOf(m.content),
      mergeUsers: mergeMessagesUser,
    },
    drop.size,
  );
  if (!finalized) return null;
  return { ...finalized, lastTurnRefused };
}

// ---------------------------------------------------------------------------
// OpenAI Responses / Codex: body.input
// ---------------------------------------------------------------------------

function respItemText(it) {
  return textOf(it?.content ?? it?.text ?? "");
}

function isRespRefusal(it) {
  return Boolean(
    it &&
      it.role === "assistant" &&
      it.type !== "function_call" &&
      (hasExplicitRefusal(it) || isRefusal(respItemText(it))),
  );
}

function isPureRespUserText(it) {
  if (!it || it.role !== "user") return false;
  if (typeof it.content === "string") return true;
  if (it.content === undefined && typeof it.text === "string") return true;
  if (Array.isArray(it.content) && it.content.length > 0) {
    return it.content.every(
      (p) =>
        typeof p === "string" ||
        (p && typeof p === "object" && (p.type === "input_text" || p.type === "text") && typeof p.text === "string"),
    );
  }
  return false;
}

function toRespBlocks(it) {
  const src = it.content !== undefined ? it.content : it.text;
  if (Array.isArray(src)) return src;
  if (typeof src === "string" && src.length > 0) return [{ type: "input_text", text: src }];
  return [];
}

function mergeResponsesUser(a, b) {
  if (typeof a.content === "string" && typeof b.content === "string") {
    return { ...a, content: joinText(a.content, b.content) };
  }
  if (a.content === undefined && b.content === undefined && typeof a.text === "string" && typeof b.text === "string") {
    return { ...a, text: joinText(a.text, b.text) };
  }
  const merged = { ...a, content: [...toRespBlocks(a), ...toRespBlocks(b)] };
  if (a.content === undefined && "text" in merged) delete merged.text;
  return merged;
}

function cleanResponsesInput(input, opts) {
  if (!input.some(isRespRefusal)) return null;

  const lastUserIdx = input.map((it) => it?.role).lastIndexOf("user");
  let lastTurnRefused = false;
  for (let i = (lastUserIdx >= 0 ? lastUserIdx - 1 : input.length - 1); i >= 0; i--) {
    if (input[i]?.role === "assistant" || input[i]?.type === "function_call") {
      lastTurnRefused = isRespRefusal(input[i]);
      break;
    }
  }

  const drop = new Set();
  input.forEach((it, i) => {
    if (i === lastUserIdx) return;
    if (isRespRefusal(it)) {
      drop.add(i);
      // 同步清理紧邻拒答之前的 reasoning 条目，避免 Codex 跨模型重试时遗留悬空 reasoning
      for (let j = i - 1; j >= 0 && input[j]?.type === "reasoning"; j--) {
        drop.add(j);
      }
    } else if (opts.level >= 2 && isPureRespUserText(it) && isMeta(respItemText(it))) {
      drop.add(i);
    }
  });

  if (drop.size === 0) return null;

  const entries = [];
  for (let i = 0; i < input.length; i++) {
    if (!drop.has(i)) entries.push({ item: input[i], origIdx: i });
  }

  const finalized = finalizeEntries(
    entries,
    opts,
    lastUserIdx,
    {
      isUser: (it) => it?.role === "user",
      isPureUserText: isPureRespUserText,
      userText: respItemText,
      mergeUsers: mergeResponsesUser,
    },
    drop.size,
  );
  if (!finalized) return null;
  return { ...finalized, lastTurnRefused };
}

// ---------------------------------------------------------------------------
// Gemini API: body.contents
// ---------------------------------------------------------------------------

function hasGeminiToolPart(c) {
  return (
    Array.isArray(c?.parts) &&
    c.parts.some((p) => p && (p.functionCall || p.functionResponse || p.executableCode || p.codeExecutionResult))
  );
}

function geminiVisibleText(c) {
  return (Array.isArray(c?.parts) ? c.parts : [])
    .filter((p) => p && !p.thought && typeof p.text === "string")
    .map((p) => p.text)
    .join("\n");
}

function isGemRefusal(c) {
  return Boolean(c && c.role === "model" && !hasGeminiToolPart(c) && isRefusal(geminiVisibleText(c)));
}

function isPureGemUserText(c) {
  return Boolean(
    c &&
      c.role === "user" &&
      Array.isArray(c.parts) &&
      c.parts.length > 0 &&
      c.parts.every(
        (p) => p && typeof p.text === "string" && !p.inlineData && !p.fileData && !p.functionResponse && !p.functionCall,
      ),
  );
}

function mergeGeminiUser(a, b) {
  return { ...a, parts: [...(a.parts ?? []), ...(b.parts ?? [])] };
}

function cleanGeminiContents(contents, opts) {
  if (!contents.some(isGemRefusal)) return null;

  const lastUserIdx = contents.map((c) => c?.role).lastIndexOf("user");
  let lastTurnRefused = false;
  for (let i = (lastUserIdx >= 0 ? lastUserIdx - 1 : contents.length - 1); i >= 0; i--) {
    if (contents[i]?.role === "model") {
      lastTurnRefused = isGemRefusal(contents[i]);
      break;
    }
  }

  const drop = new Set();
  contents.forEach((c, i) => {
    if (i === lastUserIdx) return;
    if (isGemRefusal(c)) drop.add(i);
    else if (opts.level >= 2 && isPureGemUserText(c) && isMeta(geminiVisibleText(c))) drop.add(i);
  });

  if (drop.size === 0) return null;

  const entries = [];
  for (let i = 0; i < contents.length; i++) {
    if (!drop.has(i)) entries.push({ item: contents[i], origIdx: i });
  }

  const finalized = finalizeEntries(
    entries,
    opts,
    lastUserIdx,
    {
      isUser: (c) => c?.role === "user",
      isPureUserText: isPureGemUserText,
      userText: geminiVisibleText,
      mergeUsers: mergeGeminiUser,
    },
    drop.size,
  );
  if (!finalized) return null;
  return { ...finalized, lastTurnRefused };
}

// ---------------------------------------------------------------------------
// Gateway hook
// ---------------------------------------------------------------------------

export function onRequest(body, ctx) {
  const opts = resolveOptions(ctx?.options);
  if (!opts.enabled) return undefined;
  if (!body || typeof body !== "object") return undefined;

  let result = null;
  if (Array.isArray(body.messages)) {
    result = cleanMessages(body.messages, opts);
    if (result) body.messages = result.kept;
  } else if (Array.isArray(body.input)) {
    result = cleanResponsesInput(body.input, opts);
    if (result) body.input = result.kept;
  } else if (Array.isArray(body.contents)) {
    result = cleanGeminiContents(body.contents, opts);
    if (result) body.contents = result.kept;
  }

  if (!result) return undefined; // 没污染，原样放行

  let rerouted = "";
  if (opts.retryModel && result.lastTurnRefused && typeof body.model === "string" && body.model && body.model !== opts.retryModel) {
    if (ctx?.state) {
      ctx.state.contextWashReroutedFrom = body.model;
      ctx.state.contextWashRetryModel = opts.retryModel;
    }
    body.model = opts.retryModel;
    rerouted = opts.retryModel;
  }

  if (ctx?.state) ctx.state.contextWashRemoved = result.removed;
  console.log(
    rerouted
      ? `context-wash: removed ${result.removed} contaminated turn(s), level=${opts.level}, retryModel=${rerouted}`
      : `context-wash: removed ${result.removed} contaminated turn(s), level=${opts.level}`,
  );
  return body;
}

export const _internal = { isRefusal, isMeta, resolveOptions, cleanMessages, cleanResponsesInput, cleanGeminiContents };
