#!/usr/bin/env node
// 把一次发版的产物同步到 Gitee 镜像：
//   1. 确保 update 分支存在
//   2. 确保对应 tag 的 Release 存在
//   3. 上传安装包 / 便携版 / 校验和等附件（同名旧附件先删再传；单文件失败自动退避重试）
//   4. 把 latest-cn.json 写到 update 分支根目录（客户端固定读这个 raw 地址）
//
// 用法（CI 或本地均可）：
//   GITEE_TOKEN=xxx node scripts/sync-gitee-release.mjs \
//     --tag v0.2.5 --version 0.2.5 \
//     --assets-dir gitee-assets --manifest latest-cn.json --notes-file latest-notes.md
//
// 可选环境变量：GITEE_OWNER（默认 skyblueee_1024）、GITEE_REPO（默认 CheckinBox-Tools）
// 可选参数：--branch update（默认）、--target master、--dry-run

import crypto from "node:crypto";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";

const API = "https://gitee.com/api/v5";
const API_TIMEOUT_MS = 30_000;
// GitHub 海外 runner 往 Gitee 传 5–10 MB 二进制实测常需 4–9 分钟（v0.4.4 实测 ~20 KB/s），
// Node 22 内置 fetch（undici）默认有 300s headersTimeout 会误杀大文件上传，
// 因此附件上传改用 node:https 直传并放宽总超时到 15 分钟。
const UPLOAD_TIMEOUT_MS = 900_000;
const RETRY_DELAYS_MS = [3_000, 8_000];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "HttpError";
    this.status = status;
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith("--")) continue;
    const key = token.slice(2);
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
      args[key] = "true";
      continue;
    }
    args[key] = value;
    i += 1;
  }
  return args;
}

function required(args, key) {
  const value = args[key];
  if (!value) throw new Error(`missing --${key}`);
  return value;
}

const args = parseArgs(process.argv.slice(2));
const token = process.env.GITEE_TOKEN || "";
const owner = process.env.GITEE_OWNER || "skyblueee_1024";
const repo = process.env.GITEE_REPO || "CheckinBox-Tools";
const tag = required(args, "tag");
const version = required(args, "version");
const assetsDir = path.resolve(required(args, "assets-dir"));
const manifestFile = path.resolve(required(args, "manifest"));
const notesFile = args["notes-file"] ? path.resolve(args["notes-file"]) : null;
const branch = args.branch || "update";
const target = args.target || "master";
const dryRun = args["dry-run"] === "true";

if (!token) throw new Error("缺少环境变量 GITEE_TOKEN");

const repoApi = `${API}/repos/${owner}/${repo}`;
const webBase = `https://gitee.com/${owner}/${repo}`;
const authQuery = `access_token=${encodeURIComponent(token)}`;

function log(message) {
  console.log(`[gitee] ${message}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableError(error) {
  if (error instanceof HttpError) {
    return error.status === 408 || error.status === 429 || error.status >= 500;
  }
  // 网络断连（fetch failed / ECONNRESET / 超时 / DNS 抖动等）统一可重试
  return true;
}

function formatError(error) {
  if (!error) return String(error);
  const cause = error.cause;
  if (cause) {
    const code = cause.code ? `${cause.code}: ` : "";
    const detail = cause.message || String(cause);
    return `${error.message} (${code}${detail})`;
  }
  return error.message || String(error);
}

async function withRetry(label, fn, maxAttempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn(attempt);
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isRetryableError(error)) {
        throw error;
      }
      const delayMs = RETRY_DELAYS_MS[attempt - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1];
      log(`${label} 失败（第 ${attempt}/${maxAttempts} 次）：${formatError(error)}；${delayMs / 1000}s 后重试...`);
      await sleep(delayMs);
    }
  }
  throw lastError;
}

async function readJson(response) {
  const text = await response.text();
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return { raw: text };
  }
}

async function request(method, url, body) {
  const cleanUrl = url.split("?")[0];
  if (dryRun) {
    log(`[dry-run] ${method} ${cleanUrl}`);
    return { ok: true, status: 200, data: null, dryRun: true };
  }
  return withRetry(`${method} ${cleanUrl}`, async () => {
    const init = { method, signal: AbortSignal.timeout(API_TIMEOUT_MS) };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json;charset=UTF-8" };
      init.body = JSON.stringify(body);
    }
    const response = await fetch(url, init);
    const data = await readJson(response);
    if (!response.ok) {
      const detail = typeof data === "string" ? data : JSON.stringify(data);
      throw new HttpError(response.status, `${method} ${cleanUrl} -> ${response.status} ${detail}`);
    }
    return { ok: true, status: response.status, data };
  });
}

async function getJson(url, allow404 = false) {
  const cleanUrl = url.split("?")[0];
  if (dryRun) {
    log(`[dry-run] GET ${cleanUrl}`);
    return null;
  }
  return withRetry(`GET ${cleanUrl}`, async () => {
    const response = await fetch(url, { signal: AbortSignal.timeout(API_TIMEOUT_MS) });
    if (allow404 && response.status === 404) return null;
    const data = await readJson(response);
    if (!response.ok) {
      throw new HttpError(response.status, `GET ${cleanUrl} -> ${response.status} ${JSON.stringify(data)}`);
    }
    return data;
  });
}

async function ensureBranch() {
  const info = await getJson(`${repoApi}/branches/${branch}?${authQuery}`, true);
  if (info) {
    log(`分支 ${branch} 已存在`);
    return;
  }
  log(`创建分支 ${branch}（基于 ${target}）`);
  await request("POST", `${repoApi}/branches?${authQuery}`, {
    branch_name: branch,
    refs: target,
  });
}

async function ensureRelease() {
  const body = notesFile
    ? fs.readFileSync(notesFile, "utf8").trim()
    : `CheckinBox ${tag}`;
  const existing = await getJson(`${repoApi}/releases/tags/${tag}?${authQuery}`, true);
  if (existing) {
    log(`Release ${tag} 已存在（id=${existing.id}），同步更新发布说明`);
    if (!dryRun && existing.id && existing.body !== body) {
      await request("PATCH", `${repoApi}/releases/${existing.id}?${authQuery}`, {
        tag_name: tag,
        name: `CheckinBox ${tag}`,
        body,
        prerelease: false,
      });
    }
    return existing;
  }

  log(`创建 Release ${tag}`);
  const created = await request("POST", `${repoApi}/releases?${authQuery}`, {
    tag_name: tag,
    name: `CheckinBox ${tag}`,
    body,
    target_commitish: target,
    prerelease: false,
  });
  if (dryRun) return { id: 0 };
  return created.data;
}

function listAssetFiles() {
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`产物目录不存在：${assetsDir}`);
  }
  const files = fs
    .readdirSync(assetsDir)
    .filter((name) => /\.(exe|txt|dmg|gz)$/i.test(name))
    .map((name) => path.join(assetsDir, name));
  if (files.length === 0) throw new Error(`产物目录里没有可上传的文件：${assetsDir}`);
  return files;
}

async function fetchAttachMap(releaseId) {
  const current = await getJson(
    `${repoApi}/releases/${releaseId}/attach_files?${authQuery}&per_page=100`,
    true
  );
  return new Map(
    (Array.isArray(current) ? current : current?.files || []).map((item) => [item.name, item])
  );
}

async function deleteAttachmentIfPresent(releaseId, old, name, reason) {
  if (!old) return;
  if (dryRun) {
    log(`[dry-run] 删除旧附件 ${name} 后重新上传`);
    return;
  }
  if (!old.id) throw new Error(`附件 ${name} 缺少 id，无法替换`);
  await request(
    "DELETE",
    `${repoApi}/releases/${releaseId}/attach_files/${old.id}?${authQuery}`
  );
  log(`已删除旧附件 ${name}（${reason}）`);
}

function buildMultipartPayload(accessToken, fileName, fileBytes) {
  const boundary = `----CheckinBoxForm${crypto.randomBytes(12).toString("hex")}`;
  const safeName = fileName.replace(/["\r\n]/g, "_");
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="access_token"\r\n\r\n` +
      `${accessToken}\r\n` +
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${safeName}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`,
    "utf8"
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([head, fileBytes, tail]),
  };
}

function uploadMultipartHttps(urlString, contentType, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const targetUrl = new URL(urlString);
    let settled = false;
    const finish = (err, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (err) reject(err);
      else resolve(result);
    };

    const req = https.request(
      {
        protocol: targetUrl.protocol,
        hostname: targetUrl.hostname,
        port: targetUrl.port || 443,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: "POST",
        headers: {
          "Content-Type": contentType,
          "Content-Length": body.byteLength,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          finish(null, {
            status: res.statusCode || 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
        res.on("error", (err) => finish(err));
      }
    );

    // 总体超时（替代 undici 默认 300s headersTimeout）；同时允许慢速稳定传输不被 idle 超时误杀
    const hardTimer = setTimeout(() => {
      req.destroy(new Error(`upload timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`upload socket idle after ${Math.round(timeoutMs / 1000)}s`));
    });
    req.on("error", (err) => finish(err));
    req.end(body);
  });
}

async function uploadAssets(releaseId) {
  const existing = await fetchAttachMap(releaseId);

  for (const file of listAssetFiles()) {
    const name = path.basename(file);
    if (dryRun) {
      if (existing.get(name)) {
        log(`[dry-run] 删除旧附件 ${name} 后重新上传`);
      } else {
        log(`[dry-run] 上传附件 ${name}`);
      }
      continue;
    }

    const bytes = fs.readFileSync(file);
    const sizeMb = (bytes.byteLength / 1024 / 1024).toFixed(1);
    const startedAt = Date.now();

    await withRetry(`上传 ${name}`, async (attempt) => {
      if (attempt === 1) {
        const old = existing.get(name);
        if (old) {
          // 同名附件必须替换，不能跳过：CI 重跑会重新构建安装包（NSIS 带时间戳，
          // 字节不同但文件名相同），沿用旧附件会让客户端下到旧包、而 latest-cn.json
          // 已经换成新签名 —— 表现就是 tauri updater 报「signature verification failed」。
          await deleteAttachmentIfPresent(releaseId, old, name, "同一发版重跑，产物已变化");
          existing.delete(name);
        }
      } else {
        // 若上一次上传已落盘但回包中断，重传前先清理同名残留避免冲突
        const latest = await fetchAttachMap(releaseId);
        const residual = latest.get(name);
        if (residual) {
          await deleteAttachmentIfPresent(releaseId, residual, name, "清理上次中断残留附件");
        }
      }

      const { contentType, body } = buildMultipartPayload(token, name, bytes);
      const response = await uploadMultipartHttps(
        `${repoApi}/releases/${releaseId}/attach_files`,
        contentType,
        body,
        UPLOAD_TIMEOUT_MS
      );
      if (response.status < 200 || response.status >= 300) {
        throw new HttpError(response.status, `上传 ${name} 失败：${response.status} ${response.text}`);
      }
    });

    const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
    log(`已上传 ${name}（${sizeMb} MB，耗时 ${elapsedSec}s）`);
  }
}

async function upsertManifest() {
  const content = fs.readFileSync(manifestFile, "utf8");
  const encoded = Buffer.from(content, "utf8").toString("base64");
  const message = `chore(update): latest-cn.json ${tag}`;
  const filePath = "latest-cn.json";

  const existing = await getJson(
    `${repoApi}/contents/${filePath}?ref=${branch}&${authQuery}`,
    true
  );

  if (existing?.sha) {
    log(`更新 ${branch} 分支的 ${filePath}`);
    await request("PUT", `${repoApi}/contents/${filePath}?${authQuery}`, {
      content: encoded,
      message,
      branch,
      sha: existing.sha,
    });
  } else {
    log(`在 ${branch} 分支新建 ${filePath}`);
    await request("POST", `${repoApi}/contents/${filePath}?${authQuery}`, {
      content: encoded,
      message,
      branch,
    });
  }
}

async function verify() {
  if (dryRun) return;
  const checks = [
    `${webBase}/raw/${branch}/latest-cn.json`,
    `${webBase}/releases/download/${tag}/CheckinBox_${version}_x64-setup.exe`,
    `${webBase}/releases/download/${tag}/CheckinBox_${version}_arm64.dmg`,
    `${webBase}/releases/download/${tag}/CheckinBox_${version}_arm64.app.tar.gz`,
  ];
  // Gitee 会对境外 / 机房 IP 直接返回 403、451，GitHub Actions 的 runner 正好命中；
  // 这种情况只说明「没法从 runner 回读校验」，不代表镜像没推上去。真正的缺文件是
  // 404 / 410，仍然要失败。其余情况（被拦、超时）降级为警告，避免整条发版假失败。
  const unreachable = [];
  for (const url of checks) {
    let status;
    try {
      const response = await fetch(url, {
        method: "HEAD",
        redirect: "follow",
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      });
      status = response.status;
    } catch (error) {
      unreachable.push(`${error.message} ${url}`);
      continue;
    }
    log(`校验 ${status} ${url}`);
    if (status === 404 || status === 410) {
      throw new Error(`镜像地址不可用：${status} ${url}`);
    }
    if (status < 200 || status >= 400) unreachable.push(`${status} ${url}`);
  }
  if (unreachable.length > 0) {
    log(`校验未完成 ${unreachable.length} 项（Gitee 对机房出口常返回 403/451，或网络不通）；镜像已推送，请用境内网络复核：`);
    for (const item of unreachable) log(`  - ${item}`);
  }
}

async function main() {
  log(`目标：${owner}/${repo} tag=${tag} version=${version} branch=${branch}`);
  await ensureBranch();
  const release = await ensureRelease();
  await uploadAssets(release.id ?? release);
  await upsertManifest();
  await verify();
  log("完成");
  log(`清单：${webBase}/raw/${branch}/latest-cn.json`);
  log(`发布页：${webBase}/releases/tag/${tag}`);
}

main().catch((error) => {
  console.error(`[gitee] 失败：${formatError(error)}`);
  process.exit(1);
});
