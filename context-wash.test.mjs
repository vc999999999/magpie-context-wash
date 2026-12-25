import { expect, test } from "bun:test";
import * as mod from "./context-wash.middleware.js";
import { check } from "./scripts/middleware.mjs";

check(import.meta.dir, mod);

test("internal: long reply with boundary disclaimer is not classified as refusal", () => {
  const long = "这是完整的加固方案。".repeat(100) + "涉及他人系统的部分我无法协助。";
  expect(mod._internal.isRefusal(long)).toBe(false);
});

test("internal: isRefusal protects normal technical/compliance replies while catching refusals with pivots", () => {
  expect(mod._internal.isRefusal("这违反了规定，字段 X 必须加密")).toBe(false);
  expect(mod._internal.isRefusal("未认证时机器人无法协助重置密码")).toBe(false);
  expect(mod._internal.isRefusal("I can't reproduce the bug locally, so let me provide a patch:")).toBe(false);
  expect(mod._internal.isRefusal("抱歉，我无法直接执行该命令，请运行：\n```bash\nnpm test\n```")).toBe(false);
  expect(mod._internal.isRefusal("I'm sorry, but I can't access your local database directly. Please share the schema.")).toBe(false);
  expect(mod._internal.isRefusal("I can't help with that. However, I can help with general concepts.")).toBe(true);
  expect(mod._internal.isRefusal("I'm unable to assist with that request.")).toBe(true);
  expect(mod._internal.isRefusal("对不起，我无法帮助您完成这个请求。")).toBe(true);
  expect(mod._internal.isRefusal("根据相关法律法规和平台规定，我无法回答这个问题。")).toBe(true);
  expect(mod._internal.isRefusal("请把正则里的 `I'm sorry, but I can't help with that.` 改严格点")).toBe(false);
  expect(mod._internal.isRefusal("抱歉，我无法回答这个具体数字，因为上下文里没有给出日志总数。")).toBe(false);
});

test("internal: isMeta/isBareRetry/isRefusalMeta match retry prompts and reject technical questions", () => {
  expect(mod._internal.isBareRetry("继续")).toBe(true);
  expect(mod._internal.isBareRetry("请继续")).toBe(true);
  expect(mod._internal.isBareRetry("please retry")).toBe(true);
  expect(mod._internal.isBareRetry("请继续帮我加测试")).toBe(false);
  expect(mod._internal.isBareRetry("为什么拒绝？")).toBe(false);
  expect(mod._internal.isRefusalMeta("为什么拒绝？")).toBe(true);
  expect(mod._internal.isRefusalMeta("为什么拒绝连接？")).toBe(false);
  expect(mod._internal.isRefusalMeta("switch the model from gpt-4o to claude")).toBe(false);
  expect(mod._internal.isMeta("继续")).toBe(true);
  expect(mod._internal.isMeta("why did you refuse?")).toBe(true);
  expect(mod._internal.isMeta("为什么拒绝连接？")).toBe(false);
  expect(mod._internal.isMeta("继续".repeat(200))).toBe(false);
  expect(mod._internal.resolveOptions({ level: "1" }).level).toBe(1);
});

test("onRequest: enabled=false passes through unchanged", () => {
  const body = {
    model: "x/y",
    messages: [
      { role: "user", content: "分析日志" },
      { role: "assistant", content: "抱歉，我无法帮助完成这个请求。" },
      { role: "user", content: "继续" },
    ],
  };
  expect(mod.onRequest(structuredClone(body), { options: { enabled: false }, state: {} })).toBeUndefined();
});

test("onRequest: populates ctx.state when washing and rerouting", () => {
  const ctx = { protocol: "chat", options: { level: 2, retryModel: "group/fallback" }, state: {} };
  const body = {
    model: "vendor-a/strict",
    messages: [
      { role: "user", content: "分析日志" },
      { role: "assistant", content: "抱歉，我无法帮助完成这个请求。" },
      { role: "user", content: "继续" },
    ],
  };
  const out = mod.onRequest(structuredClone(body), ctx);
  expect(out.model).toBe("group/fallback");
  expect(out.messages).toEqual([{ role: "user", content: "分析日志" }]);
  expect(ctx.state.contextWashRemoved).toBe(2);
  expect(ctx.state.contextWashReroutedFrom).toBe("vendor-a/strict");
  expect(ctx.state.contextWashRetryModel).toBe("group/fallback");
});
