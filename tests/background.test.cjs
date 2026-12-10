const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const source = readFileSync(join(__dirname, "../background.js"), "utf8");
const PHONE = "https://accounts.google.com/devicephoneverification/";
const BEGIN = PHONE + "begin";
const SHORT = "https://g.co/verify/synthetic-code";
const AT = "synthetic-at";
const DSH = "synthetic-dsh";
const TL = "NEW_SYNTHETIC_TL";
const UUID = "12345678-1234-1234-1234-123456789abc";

function pageHtml({ at = AT, dsh = DSH, tl = TL } = {}) {
  const config = {};
  if (at !== null) config.SNlM0e = at;
  if (dsh !== null) config.Qzxixc = dsh;
  const data = tl === null ? "" : `AF_initDataCallback({key: 'ds:0', data: [${JSON.stringify(tl)}]});`;
  return `<script>window.WIZ_global_data = ${JSON.stringify(config)};${data}</script>`;
}

function response(url, html = pageHtml(), options = {}) {
  const status = options.status ?? 200;
  return {
    url, status, ok: status >= 200 && status < 300,
    headers: new Headers({ "content-type": options.contentType ?? "text/html; charset=utf-8" }),
    text: async () => html,
  };
}

function loadBackground(replies = []) {
  const requests = [];
  let listener;
  const chrome = {
    declarativeNetRequest: { updateDynamicRules() {} },
    runtime: {
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: { addListener(value) { listener = value; } },
    },
  };
  const context = {
    chrome, URL, URLSearchParams,
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (!replies.length) throw new Error("测试未配置此请求");
      const reply = replies.shift();
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  runInNewContext(source, context, { filename: "background.js" });
  return {
    context, requests,
    send: (qrUrl) => new Promise((resolve) => {
      assert.equal(listener({ action: "downgradeQr", qrUrl }, {}, resolve), true);
    }),
  };
}

function params(html, url = BEGIN) {
  const { context } = loadBackground();
  return { ...context.extractVerificationParams(html, new URL(url)) };
}

function rpcReplies() {
  return [
    response(PHONE + "_/DevicePhoneVerificationUi/data/batchexecute", "synthetic-first-rpc"),
    response(PHONE + "consent", `<html>${UUID}</html>`),
    response(PHONE + "_/DevicePhoneVerificationUi/data/batchexecute", '["wrb.fr","YDtwf","[3,null,4]"]'),
  ];
}

test("兼容紧凑 ds:0 与旧 ADG TL", () => {
  assert.deepEqual(params(pageHtml()), { at: AT, dsh: DSH, tl: TL });
  const legacy = pageHtml({ tl: null }) + '<script>var token = "ADG-synthetic_old";</script>';
  assert.equal(params(legacy).tl, "ADG-synthetic_old");
});

test("ds:0 支持换行、空白、附加数据、字段顺序和嵌套对象", () => {
  const html = `<script>
    window.WIZ_global_data = { "SNlM0e" : "${AT}", "Qzxixc" : "${DSH}" };
    AF_initDataCallback({ key: 'ds:1', data: ["wrong-token"] });
    AF_initDataCallback({
      sideChannel: ${JSON.stringify({ nested: { text: 'brace } and escaped quote "' } })},
      data: [
        "${TL}", null, ["extra"]
      ],
      key : 'ds:0'
    });
  </script>`;
  assert.deepEqual(params(html), { at: AT, dsh: DSH, tl: TL });
});

test("配置和 ds:0 的 JSON 字符串先解码，保留转义后的值", () => {
  const html = String.raw`<script>
    window.WIZ_global_data = {"SNlM0e": "synthetic\u003dvalue\"quoted", "Qzxixc": "dsh\\path"};
    AF_initDataCallback({key: "ds:0", data: ["NEW\u002dTOKEN\u003d"]});
  </script>`;
  assert.deepEqual(params(html), { at: 'synthetic=value"quoted', dsh: "dsh\\path", tl: "NEW-TOKEN=" });
});

test("TL 可从同一手机验证响应的 tl 获取，但不使用大写桌面 TL", () => {
  assert.equal(params(pageHtml({ tl: null }), BEGIN + "?tl=URL_SYNTHETIC%3D").tl, "URL_SYNTHETIC=");
  assert.throws(() => params(pageHtml({ tl: null }), BEGIN + "?TL=DESKTOP_SECRET"), /缺少参数：TL/);
  assert.equal(params(pageHtml(), BEGIN + "?tl=other-token").tl, TL);
});

test("不从另一个回调或无关 data 中取 TL，也不执行页面脚本", () => {
  const html = pageHtml({ tl: null }) + `
    AF_initDataCallback({key: 'ds:0', data: []});
    AF_initDataCallback({key: 'ds:1', data: ["wrong-token"]});
    throw new Error("页面脚本不能执行");
  `;
  assert.throws(() => params(html), /缺少参数：TL/);
});

test("ds:0 只使用顶层 data，忽略嵌套同名字段", () => {
  const html = pageHtml({ tl: null }) + `
    AF_initDataCallback({sideChannel: {data: ["UNRELATED"]}, key: 'ds:0', data: ["${TL}"]});
  `;
  assert.equal(params(html).tl, TL);
});

test("嵌套 key 不能把其他回调伪装成 ds:0", () => {
  const html = pageHtml({ tl: null }) + `
    AF_initDataCallback({key: 'ds:1', sideChannel: {key: 'ds:0'}, data: ["OTHER_CALLBACK"]});
  `;
  assert.throws(() => params(html), /缺少参数：TL/);
});

test("空值和损坏的 JSON 字符串按缺字段处理", () => {
  assert.throws(() => params(pageHtml({ at: "", dsh: "   ", tl: "" })), /缺少参数：SNlM0e \/ Qzxixc \/ TL/);
  const html = String.raw`<script>{"SNlM0e":"invalid\q","Qzxixc":"valid"}</script>`;
  assert.throws(() => params(html), /缺少参数：SNlM0e \/ TL/);
});

test("短链接已重定向时复用最终 HTML，保持原 RPC 数据不变", async () => {
  const background = loadBackground([response(BEGIN + "?tl=" + TL), ...rpcReplies()]);
  const result = await background.send(SHORT);
  assert.equal(result.ok, true);
  assert.equal(background.requests.length, 4);
  assert.equal(background.requests[0].url, SHORT);
  assert.equal(background.requests[0].options.credentials, "include");
  const posts = background.requests.filter(({ options }) => options.method === "POST");
  assert.equal(posts.length, 2);
  const payloads = posts.map(({ options }) => {
    const body = new URLSearchParams(options.body);
    assert.equal(body.get("at"), AT);
    const rpc = JSON.parse(body.get("f.req"))[0][0];
    return { id: rpc[0], payload: JSON.parse(rpc[1]) };
  });
  assert.deepEqual(payloads, [
    { id: "MypxBd", payload: [TL, DSH, false, null, null, false, null, null, "browser"] },
    { id: "YDtwf", payload: [null, UUID, DSH, 7, null, TL, false] },
  ]);
});

test("二维码直接给出手机验证链接时只读取一次页面", async () => {
  const url = BEGIN + "?tl=" + TL;
  const background = loadBackground([response(url, pageHtml({ tl: null })), ...rpcReplies()]);
  assert.equal((await background.send(url)).ok, true);
  assert.equal(background.requests.length, 4);
  assert.equal(background.requests[0].url, url);
});

test("短链接解析后的入口跳转到登录页时停止", async () => {
  const html = '<a href="/devicephoneverification/begin?tl=SYNTHETIC_PRIVATE_TOKEN">';
  const background = loadBackground([
    response(SHORT, html),
    response("https://accounts.google.com/ServiceLogin?continue=SYNTHETIC_PRIVATE_TOKEN"),
  ]);
  const result = await background.send(SHORT);
  assert.equal(result.ok, false);
  assert.match(result.error, /非手机验证页面/);
  assert.ok(!result.error.includes("SYNTHETIC_PRIVATE_TOKEN"));
  assert.equal(background.requests.length, 2);
});

test("短链接 HTML 支持 JS 转义和 HTML 实体链接", async (t) => {
  const cases = [
    ['<a href="https://accounts.google.com/devicephoneverification/begin?tl=LINK_TOKEN&amp;dsh=link-dsh">', BEGIN + "?tl=LINK_TOKEN&dsh=link-dsh"],
    [String.raw`<script>location.href="https:\/\/accounts.google.com\/devicephoneverification\/begin?tl\u003dLINK_TOKEN\u0026dsh\u003dlink-dsh";</script>`, BEGIN + "?tl=LINK_TOKEN&dsh=link-dsh"],
    ['<a href="/devicephoneverification/begin?tl&#61;LINK_TOKEN&#x26;dsh=link-dsh">', BEGIN + "?tl=LINK_TOKEN&dsh=link-dsh"],
    ['<a href="devicephoneverification/begin?tl=LINK_TOKEN">', BEGIN + "?tl=LINK_TOKEN"],
  ];
  for (const [html, expected] of cases) {
    await t.test("只请求解析后的 Google 链接一次", async () => {
      const background = loadBackground([response(SHORT, html), response(expected), ...rpcReplies()]);
      assert.equal((await background.send(SHORT)).ok, true);
      assert.equal(background.requests.length, 5);
      assert.equal(background.requests[1].url, expected);
    });
  }
});

test("非法二维码链接在发请求前停止", async (t) => {
  for (const url of [
    "not-a-url", "http://g.co/verify/secret", "https://g.co.evil.example/verify/secret",
    "https://evil.example/?next=g.co/verify/secret", "https://user:secret@accounts.google.com/devicephoneverification/begin",
    "https://accounts.google.com:8443/devicephoneverification/begin",
    "https://accounts.google.com/v3/signin/challenge/iap/qrcode?TL=secret",
  ]) {
    await t.test("不访问非法来源", async () => {
      const background = loadBackground();
      const result = await background.send(url);
      assert.equal(result.ok, false);
      assert.equal(background.requests.length, 0);
      assert.ok(!result.error.includes("secret"));
    });
  }
});

test("HTTP、页面类型和读取异常立即停止，不发出 RPC 或泄露数据", async (t) => {
  const secret = "SYNTHETIC_PRIVATE_TOKEN";
  const cases = [
    [response(BEGIN + "?tl=" + secret, "private html", { status: 403 }), /HTTP 403/],
    [response("https://accounts.google.com/ServiceLogin?continue=" + secret), /非手机验证页面/],
    [response("https://evil.example/?token=" + secret), /非手机验证页面/],
    [response(BEGIN, secret, { contentType: "application/json" }), /未返回 HTML/],
    [response(SHORT, `<a href="https://evil.example/devicephoneverification/begin?tl=${secret}">`), /短链接未返回/],
    [new Error("network " + secret), /无法请求/],
    [{ ...response(BEGIN), text: async () => { throw new Error("read " + secret); } }, /无法读取/],
  ];
  for (const [reply, error] of cases) {
    await t.test("返回安全错误且零 RPC", async () => {
      const background = loadBackground([reply]);
      const result = await background.send(SHORT);
      assert.equal(result.ok, false);
      assert.match(result.error, error);
      assert.ok(!result.error.includes(secret));
      assert.ok(!result.error.includes("https://"));
      assert.equal(background.requests.length, 1);
    });
  }
});

test("缺参数时只报告缺失字段，不发出任何 RPC", async (t) => {
  const cases = [
    [{ at: null }, /缺少参数：SNlM0e；/],
    [{ dsh: null }, /缺少参数：Qzxixc；/],
    [{ tl: null }, /缺少参数：TL；/],
    [{ at: null, dsh: null, tl: null }, /缺少参数：SNlM0e \/ Qzxixc \/ TL；/],
  ];
  for (const [values, error] of cases) {
    await t.test("缺失参数立即停止", async () => {
      const background = loadBackground([response(BEGIN, pageHtml(values))]);
      const result = await background.send(SHORT);
      assert.equal(result.ok, false);
      assert.match(result.error, error);
      for (const token of [AT, DSH, TL]) assert.ok(!result.error.includes(token));
      assert.equal(background.requests.length, 1);
    });
  }
});
