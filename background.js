const IPAD_MINI_UA = "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1";

function setupRules() {
  chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [1, 2],
    addRules: [
      {
        // 规则 1：覆盖 accounts.google.com 全路径（包括 /uplevelingstep/*、/v3/signin/* 以及提交 6 位验证码的 /_/IdvUplevelingUi/data/batchexecute 接口）
        id: 1,
        priority: 1,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "User-Agent", operation: "set", value: IPAD_MINI_UA },
            { header: "Sec-CH-UA", operation: "remove" },
            { header: "Sec-CH-UA-Mobile", operation: "remove" },
            { header: "Sec-CH-UA-Platform", operation: "remove" },
            { header: "Sec-CH-UA-Platform-Version", operation: "remove" },
            { header: "Sec-CH-UA-Model", operation: "remove" },
            { header: "Sec-CH-UA-Full-Version-List", operation: "remove" },
            { header: "Sec-CH-UA-Arch", operation: "remove" },
            { header: "Sec-CH-UA-Bitness", operation: "remove" }
          ]
        },
        condition: {
          urlFilter: "||accounts.google.com/*",
          excludedRequestDomains: [],
          resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"]
        }
      },
      {
        // 规则 2：更高优先级，仅对后台模拟手机扫二维码的 /devicephoneverification/* 使用 iPhone UA
        id: 2,
        priority: 10,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            { header: "User-Agent", operation: "set", value: IPHONE_UA },
            { header: "Sec-CH-UA", operation: "remove" },
            { header: "Sec-CH-UA-Mobile", operation: "remove" },
            { header: "Sec-CH-UA-Platform", operation: "remove" },
            { header: "Sec-CH-UA-Platform-Version", operation: "remove" },
            { header: "Sec-CH-UA-Model", operation: "remove" },
            { header: "Sec-CH-UA-Full-Version-List", operation: "remove" }
          ]
        },
        condition: {
          urlFilter: "||accounts.google.com/devicephoneverification/*",
          resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"]
        }
      }
    ]
  });
}

chrome.runtime.onInstalled.addListener(setupRules);
chrome.runtime.onStartup.addListener(setupRules);
setupRules();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action === "downgradeQr") {
    handleDowngrade(msg.qrUrl).then(sendResponse).catch(err => {
      sendResponse({ ok: false, error: String(err) });
    });
    return true;
  }
});

function parsePageUrl(value) {
  try {
    return new URL(value);
  } catch {
    throw new Error("二维码链接无效，请重新打开 Google 验证入口");
  }
}

function isPhoneVerificationUrl(url) {
  return url.protocol === "https:" && url.hostname === "accounts.google.com" &&
    !url.port && !url.username && !url.password &&
    url.pathname.startsWith("/devicephoneverification/");
}

function isVerificationShortUrl(url) {
  return url.protocol === "https:" && url.hostname === "g.co" &&
    !url.port && !url.username && !url.password &&
    url.pathname.startsWith("/verify/");
}

async function fetchVerificationHtml(url) {
  let response;
  try {
    response = await fetch(url.href, { credentials: "include" });
  } catch {
    // fetch 的原始异常可能包含会话 URL，不直接展示给用户。
    throw new Error("无法请求 Google 验证页面，请检查网络后重试");
  }
  if (!response.ok) {
    throw new Error(`Google 验证页面请求失败（HTTP ${response.status}），请重新打开验证入口后重试`);
  }
  const finalUrl = parsePageUrl(response.url);
  if (!isPhoneVerificationUrl(finalUrl) && !isVerificationShortUrl(finalUrl)) {
    throw new Error("请求被重定向到非手机验证页面，二维码可能已过期，请重新打开验证入口");
  }
  const contentType = response.headers.get("content-type") || "";
  if (contentType && !/^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(contentType)) {
    throw new Error("Google 验证入口未返回 HTML 页面，请重新打开验证入口");
  }
  let html;
  try {
    html = await response.text();
  } catch {
    throw new Error("无法读取 Google 验证页面，请检查网络后重试");
  }
  return { html, url: finalUrl };
}

function extractShortLinkTarget(html) {
  const decoded = html
    .replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, "/")
    .replace(/&(?:amp|quot|apos|#(\d+)|#x([0-9a-f]+));/gi, (entity, decimal, hex) => {
      if (decimal || hex) {
        const code = parseInt(decimal || hex, decimal ? 10 : 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
      }
      return { "&amp;": "&", "&quot;": '"', "&apos;": "'" }[entity.toLowerCase()];
    });
  const match = decoded.match(/(?:^|["'\s=;])((?:https:\/\/accounts\.google\.com\/|\/)?devicephoneverification\/begin\?[^"'\\\s<>]+)/);
  return match ? new URL(match[1], "https://accounts.google.com/") : null;
}

async function readVerificationPage(qrUrl) {
  const url = parsePageUrl(qrUrl);
  if (!isPhoneVerificationUrl(url) && !isVerificationShortUrl(url)) {
    throw new Error("二维码不是 Google 手机验证链接，请重新打开验证入口");
  }
  const page = await fetchVerificationHtml(url);
  // fetch 已跟随 HTTP 重定向，直接使用最终页面，避免重复访问验证入口。
  if (isPhoneVerificationUrl(page.url)) return page;

  const target = extractShortLinkTarget(page.html);
  if (!target) {
    throw new Error("短链接未返回手机验证页面，二维码可能已过期，请重新打开验证入口");
  }
  const resolvedPage = await fetchVerificationHtml(target);
  if (!isPhoneVerificationUrl(resolvedPage.url)) {
    throw new Error("短链接未进入手机验证页面，请重新打开验证入口");
  }
  return resolvedPage;
}

function decodeJsonString(value) {
  try {
    const decoded = JSON.parse(value);
    return typeof decoded === "string" && decoded.trim() ? decoded : "";
  } catch {
    return "";
  }
}

function extractConfigString(html, key) {
  const match = html.match(new RegExp(`"${key}"\\s*:\\s*("(?:\\\\.|[^"\\\\])*")`));
  return match ? decodeJsonString(match[1]) : "";
}

function findObjectEnd(source, start) {
  let depth = 0;
  let quote = "";
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{") {
      depth++;
    } else if (char === "}" && --depth === 0) {
      return i;
    }
  }
  return -1;
}

function extractCallbackFields(source) {
  const fields = {};
  let depth = 0;
  let quote = "";
  let propertyStart = true;
  for (let i = 1; i < source.length - 1; i++) {
    const char = source[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = "";
      continue;
    }
    if (depth === 0 && propertyStart && !/\s/.test(char)) {
      const property = source.slice(i).match(/^(?:(key|data)|["'](key|data)["'])\s*:\s*/);
      if (property) fields[property[1] || property[2]] = source.slice(i + property[0].length);
      propertyStart = false;
    }
    if (char === '"' || char === "'") quote = char;
    else if ("{[(".includes(char)) depth++;
    else if ("}])".includes(char)) depth--;
    else if (char === "," && depth === 0) propertyStart = true;
  }
  return fields;
}

function extractDs0Tl(html) {
  // 只读取同一个 ds:0 回调中的 data 首项，不执行页面脚本。
  const callbacks = /\bAF_initDataCallback\s*\(\s*\{/g;
  let callback;
  while ((callback = callbacks.exec(html))) {
    const start = callbacks.lastIndex - 1;
    const end = findObjectEnd(html, start);
    if (end < 0) break;
    callbacks.lastIndex = end + 1;
    // 嵌套 sideChannel 的同名字段不能作为回调的 key 或 data。
    const fields = extractCallbackFields(html.slice(start, end + 1));
    if (!/^(['"])ds:0\1\s*[,}]/.test(fields.key || "")) continue;
    const match = (fields.data || "").match(/^\[\s*("(?:\\.|[^"\\])*")/);
    const tl = match ? decodeJsonString(match[1]) : "";
    if (tl) return tl;
  }
  return "";
}

function extractVerificationParams(html, url) {
  const at = extractConfigString(html, "SNlM0e");
  const dsh = extractConfigString(html, "Qzxixc");
  const legacyTl = html.match(/\bADG-[A-Za-z0-9_-]+/);
  // URL 的 tl 只来自已校验的手机验证响应，不使用桌面二维码页的 TL。
  const urlTl = url.searchParams.get("tl") || "";
  const tl = extractDs0Tl(html) || (urlTl.trim() ? urlTl : "") || (legacyTl ? legacyTl[0] : "");
  const missing = [["SNlM0e", at], ["Qzxixc", dsh], ["TL", tl]]
    .filter(([, value]) => !value).map(([key]) => key);
  if (missing.length) {
    throw new Error(`手机验证页面缺少参数：${missing.join(" / ")}；请重新打开验证入口，若仍失败则页面格式可能已变化`);
  }
  return { at, dsh, tl };
}

async function handleDowngrade(qrUrl) {
  const page = await readVerificationPage(qrUrl);
  const { at, dsh, tl } = extractVerificationParams(page.html, page.url);

  async function callRpc(rpcid, payload, sourcePath) {
    const url = `https://accounts.google.com/devicephoneverification/_/DevicePhoneVerificationUi/data/batchexecute?rpcids=${rpcid}&source-path=${sourcePath}&hl=en&tl=${encodeURIComponent(tl)}&rt=c`;
    const body = new URLSearchParams({
      "f.req": JSON.stringify([[[rpcid, JSON.stringify(payload), null, "generic"]]]),
      "at": at
    });
    const r = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: body.toString()
    });
    return await r.text();
  }

  await callRpc("MypxBd", [tl, dsh, false, null, null, false, null, null, "browser"], "%2Fdevicephoneverification%2Finitiate");

  const consentUrl = `https://accounts.google.com/devicephoneverification/consent?flow=browser&plt&dsh=${encodeURIComponent(dsh)}&hl=en&tl=${encodeURIComponent(tl)}`;
  const consentResp = await fetch(consentUrl, { credentials: "include" });
  const consentHtml = await consentResp.text();
  const uuidMatch = consentHtml.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
  if (!uuidMatch) {
    throw new Error("未能从 consent 页面提取到 UUID");
  }
  const rid = uuidMatch[0];

  const ydResp = await callRpc("YDtwf", [null, rid, dsh, 7, null, tl, false], "%2Fdevicephoneverification%2Fmodacintro");
  return { ok: true, rid, ydResp };
}
