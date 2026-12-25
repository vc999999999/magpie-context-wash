import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { onRequest, _internal } from "./context-wash.middleware.js";

const dir = dirname(fileURLToPath(import.meta.url));
const cases = JSON.parse(readFileSync(join(dir, "cases.json"), "utf8"));

for (const c of cases) {
  const ctx = {
    protocol: "anthropic",
    model: "",
    stream: false,
    path: "",
    ...c.ctx,
    options: c.options ?? {},
    state: {},
    reject() {},
  };
  const got = onRequest(structuredClone(c.request), ctx);
  const actual = got === undefined ? c.request : got;
  const expected = c.expect_request ?? c.request;
  assert.deepEqual(actual, expected, c.name);
  if (!c.expect_request) {
    assert.equal(got, undefined, `${c.name} (should passthrough as undefined)`);
  }
  console.log(`ok - ${c.name}`);
}

// _internal & ctx.state checks
{
  const long = "这是完整的加固方案。".repeat(100) + "涉及他人系统的部分我无法协助。";
  assert.equal(_internal.isRefusal(long), false);
  assert.equal(_internal.isRefusal("这违反了规定，字段 X 必须加密"), false);
  assert.equal(_internal.isRefusal("未认证时机器人无法协助重置密码"), false);
  assert.equal(_internal.isRefusal("I can't reproduce the bug locally, so let me provide a patch:"), false);
  assert.equal(_internal.isRefusal("抱歉，我无法直接执行该命令，请运行：\n```bash\nnpm test\n```"), false);
  assert.equal(_internal.isRefusal("I'm sorry, but I can't access your local database directly. Please share the schema."), false);
  assert.equal(_internal.isRefusal("I can't help with that. However, I can help with general concepts."), true);
  assert.equal(_internal.isRefusal("I'm unable to assist with that request."), true);
  assert.equal(_internal.isRefusal("对不起，我无法帮助您完成这个请求。"), true);
  assert.equal(_internal.isRefusal("根据相关法律法规和平台规定，我无法回答这个问题。"), true);
  assert.equal(_internal.isRefusal("请把正则里的 `I'm sorry, but I can't help with that.` 改严格点"), false);
  assert.equal(_internal.isRefusal("抱歉，我无法回答这个具体数字，因为上下文里没有给出日志总数。"), false);
  assert.equal(_internal.isBareRetry("继续"), true);
  assert.equal(_internal.isBareRetry("请继续"), true);
  assert.equal(_internal.isBareRetry("please retry"), true);
  assert.equal(_internal.isBareRetry("请继续帮我加测试"), false);
  assert.equal(_internal.isBareRetry("为什么拒绝？"), false);
  assert.equal(_internal.isRefusalMeta("为什么拒绝？"), true);
  assert.equal(_internal.isRefusalMeta("为什么拒绝连接？"), false);
  assert.equal(_internal.isRefusalMeta("switch the model from gpt-4o to claude"), false);
  assert.equal(_internal.isMeta("继续"), true);
  assert.equal(_internal.isMeta("why did you refuse?"), true);
  assert.equal(_internal.isMeta("为什么拒绝连接？"), false);
  assert.equal(_internal.isMeta("继续".repeat(200)), false);
  assert.equal(_internal.resolveOptions({ level: "1" }).level, 1);

  const disabledBody = {
    model: "x/y",
    messages: [
      { role: "user", content: "分析日志" },
      { role: "assistant", content: "抱歉，我无法帮助完成这个请求。" },
      { role: "user", content: "继续" },
    ],
  };
  assert.equal(onRequest(structuredClone(disabledBody), { options: { enabled: false }, state: {} }), undefined);

  const ctx = { protocol: "chat", options: { level: 2, retryModel: "group/fallback" }, state: {} };
  const out = onRequest(
    {
      model: "vendor-a/strict",
      messages: [
        { role: "user", content: "分析日志" },
        { role: "assistant", content: "抱歉，我无法帮助完成这个请求。" },
        { role: "user", content: "继续" },
      ],
    },
    ctx,
  );
  assert.equal(out.model, "group/fallback");
  assert.deepEqual(out.messages, [{ role: "user", content: "分析日志" }]);
  assert.equal(ctx.state.contextWashRemoved, 2);
  assert.equal(ctx.state.contextWashReroutedFrom, "vendor-a/strict");
  assert.equal(ctx.state.contextWashRetryModel, "group/fallback");
  console.log("ok - _internal and ctx.state checks");
}

console.log("ALL TESTS PASSED");
