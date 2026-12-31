#!/usr/bin/env node
// 本机中转发布脚本：当 GitHub Actions 海外 runner 上传 Gitee 过慢或超时时，
// 直接从 GitHub Draft/Published Release 拉取 CI 已签名的产物，校验 SHA256，
// 转换 latest-cn.json 后清代理直连同步到 Gitee，并可选公开 GitHub Release。
//
// 用法：
//   npm run release:gitee -- --tag v0.4.4 [--publish] [--only-missing] [--dry-run]
//   （省略 --tag 时默认读取 package.json 的版本号拼 v<version>）
//
// 凭据读取顺序（绝不打印、绝不入库）：
//   1. 环境变量 GITEE_TOKEN
//   2. 项目根目录 .env.local 中的 GITEE_TOKEN=...（已被 .gitignore 忽略）

import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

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

function log(message) {
  console.log(`[relay] ${message}`);
}

function readDotEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return {};
  const map = {};
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    map[key] = val;
  }
  return map;
}

function resolveGiteeToken() {
  if (process.env.GITEE_TOKEN && process.env.GITEE_TOKEN.trim()) {
    return process.env.GITEE_TOKEN.trim();
  }
  const envLocal = readDotEnvFile(path.join(ROOT_DIR, ".env.local"));
  if (envLocal.GITEE_TOKEN && envLocal.GITEE_TOKEN.trim()) {
    return envLocal.GITEE_TOKEN.trim();
  }
  throw new Error(
    "未找到 GITEE_TOKEN：请在项目根目录 .env.local 填入 GITEE_TOKEN=<令牌>，或设置环境变量 GITEE_TOKEN"
  );
}

function resolveGhCommand() {
  if (process.env.GH_BIN && fs.existsSync(process.env.GH_BIN)) {
    return process.env.GH_BIN;
  }
  // 优先本机 PATH 中的 gh（吃本机代理，下载速度快），找不到再兜底 Antigravity 插件内置 gh
  try {
    execFileSync("gh", ["--version"], { stdio: "ignore" });
    return "gh";
  } catch {
    // fallback below
  }
  const pluginGh =
    process.platform === "win32"
      ? path.join(
          os.homedir(),
          ".gemini",
          "config",
          "plugins",
          "github",
          "skills",
          "github",
          "scripts",
          "gh.cmd"
        )
      : path.join(
          os.homedir(),
          ".gemini",
          "config",
          "plugins",
          "github",
          "skills",
          "github",
          "scripts",
          "gh"
        );
  if (fs.existsSync(pluginGh)) return pluginGh;
  throw new Error("未找到 gh CLI，请先安装 GitHub CLI 或设置 GH_BIN");
}

function runGh(ghCmd, args, extraOpts = {}) {
  const isCmd = process.platform === "win32" && /\.cmd$/i.test(ghCmd);
  if (isCmd) {
    return execFileSync("cmd.exe", ["/c", ghCmd, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...extraOpts,
    });
  }
  return execFileSync(ghCmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...extraOpts,
  });
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex").toLowerCase();
}

function parseSha256Sums(filePath) {
  const entries = [];
  const raw = fs.readFileSync(filePath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match) {
      entries.push({ sha256: match[1].toLowerCase(), name: match[2].trim() });
    }
  }
  return entries;
}

function downloadWithCurl(url, destPath, noProxy = false) {
  const curlBin = process.platform === "win32" ? "curl.exe" : "curl";
  const args = ["-fSL", "--retry", "2", "--max-time", "300"];
  if (noProxy) args.push("--noproxy", "*");
  args.push(url, "-o", destPath);
  execFileSync(curlBin, args, { stdio: "inherit" });
}

function buildDirectEnv(giteeToken, giteeOwner, giteeRepo) {
  const env = { ...process.env };
  for (const key of [
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "NODE_USE_ENV_PROXY",
  ]) {
    delete env[key];
  }
  env.GITEE_TOKEN = giteeToken;
  env.GITEE_OWNER = giteeOwner;
  env.GITEE_REPO = giteeRepo;
  return env;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, "package.json"), "utf8"));
  const tag = args.tag || `v${pkg.version}`;
  const version = args.version || tag.replace(/^v/, "");
  const ghRepo = args["gh-repo"] || "skyblueeelabs/CheckinBox-Tools";
  const giteeOwner = args["gitee-owner"] || process.env.GITEE_OWNER || "skyblueee_1024";
  const giteeRepo = args["gitee-repo"] || process.env.GITEE_REPO || "CheckinBox-Tools";
  const publishGithub = args.publish === "true";
  const dryRun = args["dry-run"] === "true";
  const keepTemp = args["keep-temp"] === "true";

  const giteeToken = dryRun && !process.env.GITEE_TOKEN
    ? (() => {
        try {
          return resolveGiteeToken();
        } catch {
          return "dry-run-placeholder";
        }
      })()
    : resolveGiteeToken();

  const ghCmd = resolveGhCommand();
  log(`目标：GitHub ${ghRepo} ${tag} -> Gitee ${giteeOwner}/${giteeRepo}（gh=${ghCmd}）`);

  const releaseInfo = JSON.parse(
    runGh(ghCmd, [
      "release",
      "view",
      tag,
      "-R",
      ghRepo,
      "--json",
      "isDraft,tagName,body,assets",
    ])
  );
  const assets = releaseInfo.assets || [];
  if (assets.length === 0) {
    throw new Error(`GitHub Release ${tag} 下没有任何资产`);
  }
  log(`已读取 GitHub Release ${tag}（isDraft=${releaseInfo.isDraft}，资产数=${assets.length}）`);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `checkinbox-relay-${tag}-`));
  const assetsDir = path.join(workDir, "gitee-assets");
  fs.mkdirSync(assetsDir, { recursive: true });

  try {
    const notesPath = path.join(workDir, "release-body.md");
    fs.writeFileSync(notesPath, `${(releaseInfo.body || "").trim()}\n`, "utf8");

    // 逐个拉取资产（公开 Release 走 curl 吃本机高速代理；Draft Release 走 gh release download 单文件串行拉取避免并发卡顿）
    const ghDownloadBase = `https://github.com/${ghRepo}/releases/download/${tag}`;
    for (const asset of assets) {
      const dest = path.join(workDir, asset.name);
      const sizeMb = (asset.size / 1024 / 1024).toFixed(2);
      const t0 = Date.now();
      log(`拉取 ${asset.name}（${sizeMb} MB）...`);
      if (!releaseInfo.isDraft) {
        downloadWithCurl(`${ghDownloadBase}/${encodeURIComponent(asset.name)}`, dest, false);
      } else {
        runGh(
          ghCmd,
          [
            "release",
            "download",
            tag,
            "-R",
            ghRepo,
            "--pattern",
            asset.name,
            "--dir",
            workDir,
            "--clobber",
          ],
          { stdio: "inherit" }
        );
      }
      log(`拉取完成 ${asset.name}（${((Date.now() - t0) / 1000).toFixed(1)}s）`);
    }

    // 严格核对 SHA256SUMS.txt
    const sumsPath = path.join(workDir, "SHA256SUMS.txt");
    if (!fs.existsSync(sumsPath)) {
      throw new Error("缺少 SHA256SUMS.txt，拒绝继续上传");
    }
    const sums = parseSha256Sums(sumsPath);
    if (sums.length === 0) {
      throw new Error("SHA256SUMS.txt 内容为空或格式无法解析");
    }
    for (const item of sums) {
      const targetFile = path.join(workDir, item.name);
      if (!fs.existsSync(targetFile)) {
        throw new Error(`SHA256SUMS.txt 中的文件缺失：${item.name}`);
      }
      const actual = sha256File(targetFile);
      if (actual !== item.sha256) {
        throw new Error(`SHA256 校验失败 ${item.name}：期望 ${item.sha256}，实际 ${actual}`);
      }
      log(`SHA256 校验通过：${item.name}`);
    }

    // 收集除 latest.json 外的 5 个 Gitee 附件
    for (const asset of assets) {
      if (!/\.(exe|txt|dmg|gz)$/i.test(asset.name)) continue;
      fs.copyFileSync(path.join(workDir, asset.name), path.join(assetsDir, asset.name));
    }

    // 由 latest.json 原样生成 latest-cn.json（保留 minisign 签名，仅替换 URL 前缀）
    const latestPath = path.join(workDir, "latest.json");
    if (!fs.existsSync(latestPath)) {
      throw new Error("缺少 latest.json，无法生成 latest-cn.json");
    }
    const latestRaw = fs.readFileSync(latestPath, "utf8");
    const giteeDownloadBase = `https://gitee.com/${giteeOwner}/${giteeRepo}/releases/download/${tag}`;
    if (!latestRaw.includes(ghDownloadBase)) {
      throw new Error(`latest.json 中未找到预期前缀：${ghDownloadBase}`);
    }
    const cnRaw = latestRaw.replaceAll(ghDownloadBase, giteeDownloadBase);
    const cnObj = JSON.parse(cnRaw);
    if (cnObj.version !== version) {
      throw new Error(`latest-cn.json 版本号不匹配：期望 ${version}，实际 ${cnObj.version}`);
    }
    const cnPath = path.join(workDir, "latest-cn.json");
    fs.writeFileSync(cnPath, cnRaw, "utf8");
    log(`已生成 latest-cn.json（version=${cnObj.version}）`);

    // 清代理直连调用 sync-gitee-release.mjs
    const syncArgs = [
      path.join(ROOT_DIR, "scripts", "sync-gitee-release.mjs"),
      "--tag",
      tag,
      "--version",
      version,
      "--assets-dir",
      assetsDir,
      "--manifest",
      cnPath,
      "--notes-file",
      notesPath,
    ];
    if (dryRun) syncArgs.push("--dry-run");

    log("开始直连同步到 Gitee（已清除代理环境变量）...");
    execFileSync(process.execPath, syncArgs, {
      cwd: ROOT_DIR,
      env: buildDirectEnv(giteeToken, giteeOwner, giteeRepo),
      stdio: "inherit",
    });

    if (publishGithub) {
      if (dryRun) {
        log(`[dry-run] gh release edit ${tag} -R ${ghRepo} --draft=false --latest`);
      } else if (releaseInfo.isDraft) {
        log(`公开 GitHub Release ${tag} 并设为 Latest...`);
        runGh(ghCmd, ["release", "edit", tag, "-R", ghRepo, "--draft=false", "--latest"], {
          stdio: "inherit",
        });
      } else {
        log(`GitHub Release ${tag} 已是公开状态，无需重复公开`);
      }
    }

    log("本机中转全部完成");
  } finally {
    if (keepTemp) {
      log(`保留临时目录：${workDir}`);
    } else {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }
}

try {
  main();
} catch (error) {
  console.error(`[relay] 失败：${error.message}`);
  process.exit(1);
}
