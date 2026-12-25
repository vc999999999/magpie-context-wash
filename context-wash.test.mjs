import { expect, test } from "bun:test";
import * as mod from "./context-wash.middleware.js";
import { check } from "./scripts/middleware.mjs";

check(import.meta.dir, mod);

test("internal: long reply with boundary disclaimer is not classified as refusal", () => {
  const long = "这是完整的加固方案。".repeat(100) + "涉及他人系统的部分我无法协助。";
  expect(mod._internal.isRefusal(long)).toBe(false);
});

test("internal: isMeta matches short retry prompts and rejects long messages", () => {
  expect(mod._internal.isMeta("继续")).toBe(true);
  expect(mod._internal.isMeta("why did you refuse?")).toBe(true);
  expect(mod._internal.isMeta("继续".repeat(200))).toBe(false);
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
