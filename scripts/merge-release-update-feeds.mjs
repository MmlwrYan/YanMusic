#!/usr/bin/env node
/**
 * 合并各架构的自动更新 feed（v2.0.1，NB-01 / NB-02 / NB-15）。
 *
 * ## 为什么必须合并
 *
 * `electron-builder@26.15.3` 的更新 feed 命名**与架构无关**（已从本仓依赖源码核实）：
 *
 *   - Windows：不论 x64 还是 arm64，都写 `release/latest.yml`；
 *   - macOS  ：不论 arm64 还是 x64，都写 `release/latest-mac.yml`；
 *   - 只有 Linux 按架构分：`latest-linux.yml` / `latest-linux-arm64.yml`。
 *
 * 若各腿直接上传同名文件，`actions/download-artifact` 合并到同一目录时后到者覆盖先到者：
 *
 *   - Windows arm64 拿到只含 x64 安装包的 `latest.yml` —— `NsisUpdater` 的
 *     `findFile(files, "exe")` 会按 `process.arch` 在 `files` 里挑文件，但旧 feed
 *     根本没有 arm64 条目，于是退回第一个 `.exe`（x64 包）；
 *   - macOS x64 的 `latest-mac.yml` 被整份丢弃 —— `MacUpdater.filterFilesForArch`
 *     会把 arm64 文件全过滤掉，最后 `ERR_UPDATER_ZIP_FILE_NOT_FOUND`。
 *
 * 因此 build job 先把本腿的 feed 复制成**唯一中间名**再上传：
 *
 *   `latest-win-x64.yml` / `latest-win-arm64.yml` / `latest-mac-arm64.yml` / `latest-mac-x64.yml`
 *
 * 本脚本在 release job 里（下载产物之后、清单守卫之前）把它们合并成最终
 * `latest.yml` / `latest-mac.yml`，并删除中间文件，最终发布产物仍是 **22 个**
 * （18 个平台产物 + 4 个最终元数据）。
 *
 * ## 合并结果为什么能被 updater 正确选中（本仓 `electron-updater@6.8.9` 源码）
 *
 *   - `providers/Provider.js` 的 `findFile(files, extension)`：先按扩展名过滤，再在
 *     `url.pathname` / `info.url` 里找包含 `process.arch` 的条目 —— 所以 Windows 的
 *     `files` 同时列 `...-x64.exe` 与 `...-arm64.exe` 时，x64 客户端挑 x64、arm64 客户端挑 arm64；
 *   - `MacUpdater.filterFilesForArch`：arm64 Mac 优先保留名字含 `arm64` 的文件，
 *     x64 Mac 排除这些文件 —— 所以 `files` 同时列 arm64/x64 的 zip 与 dmg 时两边都能选到本体。
 *
 * 合并时 `files` 同时保留两腿的**全部**条目（macOS 包含 zip 与 dmg，两者都是发布产物），
 * 其余顶层字段（`version` / `path` / `sha512` / `releaseDate`）沿用**主 feed**：
 *   - Windows 以 x64 为主（v2.0.0 实际发布过的 `latest.yml` 就来自 x64 腿）；
 *   - macOS 以 arm64 为主（v2.0.0 实际发布过的 `latest-mac.yml` 就来自 arm64 腿）。
 * 这样旧字段的语义尽量不变；新客户端只按 `files` + 架构选包。
 *
 * ## 只依赖 Node 内置模块
 *
 * release job **不安装依赖**（没有 `pnpm install`），所以本脚本只 import `node:*`；
 * `tests/ci-update-feeds.test.ts` 有一条源码守卫钉住这一点。不要改成 import `js-yaml` 等第三方包。
 *
 * ## fail-closed（NB-15：守卫不能只看文件名）
 *
 * 在落盘之前逐项校验，任何一项不满足都直接失败（退出码非 0）：
 *   1. 4 份中间 feed 必须齐全（缺任何一份都会退化成单架构 feed）；
 *   2. 每份 feed 必须能被解析，且 `files` 非空、条目带合法的 `url` / `sha512`；
 *   3. 每个条目文件名里的架构标记必须与该中间 feed 约定的架构一致，
 *      且该腿确实包含自己的主产物（Windows 的 `-x64.exe`/`-arm64.exe`；macOS 的 `mac-*.zip`）；
 *   4. 两腿 `version` 必须一致，且（若给了 `--version` 或 `GITHUB_REF_NAME`）等于目标版本；
 *   5. 合并后的 `files` 不允许出现重复 `url`（两腿 artifact 接错/重复上传会在这里暴露）；
 *   6. `files` 引用的产物必须真实存在于发布目录，且 **sha512 与 size 都与 feed 一致**；
 *   7. 落盘前再解析一遍合并结果，确认条目顺序/数量/双架构覆盖都没有在拼接中丢失。
 *
 * 只有以上全部通过，才会写出最终 feed 并删除中间文件。
 *
 * ## 用法
 *
 * ```bash
 * node scripts/merge-release-update-feeds.mjs release-artifacts --version=v2.0.1
 * ```
 *
 * 退出码 0 = 合并成功；非 0 = 校验失败（此时不会写出最终 feed，也不会删中间文件）。
 */

import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 需要合并的 feed 组。
 *
 * - `inputs[0]` 是主 feed：合并结果的 `version` / `path` / `sha512` / `releaseDate`
 *   等非 `files` 字段来自它，其余 feed 只贡献 `files` 条目。
 * - `requiredUrlSuffix` 是该腿必须含有的主产物后缀，用来防止两腿 artifact 接错
 *   （例如 arm64 腿的 feed 被误命名成 `latest-win-x64.yml`）。
 * - 顺序即合并顺序：Windows 为 x64 → arm64；macOS 为 arm64 → x64。
 */
export const UPDATE_FEED_MERGES = [
  {
    platform: 'Windows',
    output: 'latest.yml',
    inputs: [
      { arch: 'x64', file: 'latest-win-x64.yml', requiredUrlSuffix: 'Windows-Setup-x64.exe' },
      { arch: 'arm64', file: 'latest-win-arm64.yml', requiredUrlSuffix: 'Windows-Setup-arm64.exe' },
    ],
  },
  {
    platform: 'macOS',
    output: 'latest-mac.yml',
    inputs: [
      { arch: 'arm64', file: 'latest-mac-arm64.yml', requiredUrlSuffix: 'mac-arm64.zip' },
      { arch: 'x64', file: 'latest-mac-x64.yml', requiredUrlSuffix: 'mac-x64.zip' },
    ],
  },
];

/** build job 上传、合并后删除的 4 个中间 feed 文件名。 */
export const UPDATE_FEED_INTERMEDIATES = UPDATE_FEED_MERGES.flatMap((group) =>
  group.inputs.map((spec) => spec.file),
);

/** 合并脚本产出的最终 feed 文件名（必须是 release-asset-manifest 允许清单里的元数据）。 */
export const UPDATE_FEED_OUTPUTS = UPDATE_FEED_MERGES.map((group) => group.output);

// electron-builder 用 js-yaml 的默认块风格写 feed；这里只解析该子集，遇到其它写法 fail-closed。
const TOP_LEVEL_KEY = /^([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const ITEM_START = /^([ \t]*)-\s+([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;
const ITEM_FIELD = /^([ \t]*)([A-Za-z_][A-Za-z0-9_-]*):(?:[ \t]+(.*))?$/;

/**
 * 解析一个 YAML 标量（plain / 单引号 / 双引号）。
 *
 * feed 里的值只有版本号、文件名、base64 哈希、ISO 日期与整数，不涉及多行/折叠标量；
 * 遇到不认识的形态直接抛错，避免「猜错值却继续发布」。
 */
const parseScalar = (rawText, where) => {
  const text = rawText.trim();
  if (text === '') return '';
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) {
      throw new Error(`${where}: 单引号标量未闭合：${JSON.stringify(text)}`);
    }
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"')) {
      throw new Error(`${where}: 双引号标量未闭合：${JSON.stringify(text)}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${where}: 双引号标量解析失败：${JSON.stringify(text)}`);
    }
  }
  return text;
};

/**
 * 解析 electron-builder 生成的更新 feed（顶层标量映射 + 一个 `files` 块序列）。
 *
 * 返回的对象同时保留**原始行**：
 *   - `beforeFiles`：`files:` 行及其之前的内容；
 *   - `files[i].rawLines`：第 i 个条目的原始行（含 `- url:` 与后续字段）；
 *   - `afterFiles`：`files` 块之后的内容。
 * 合并时直接拼接这些原始行，只移动 `files` 条目 —— 其余字段的格式/引号/顺序原样保留，
 * 不需要自己序列化 YAML，也就不会把 `sha512` 之类的值写坏。
 *
 * @param {string} rawText
 * @param {string} [label]
 */
export const parseUpdateFeed = (rawText, label = 'feed') => {
  const normalized = String(rawText)
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  // 文件末尾空行不承载信息；输出时统一补一个换行。
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();

  const topLevel = new Map();
  const files = [];
  let filesLineIndex = -1;
  let filesBlockEnd = -1;
  let itemIndent = null;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    if (/^[ \t]/.test(line)) {
      throw new Error(
        `${label}: 第 ${i + 1} 行出现意外缩进（不是 electron-builder 生成的标准 feed 格式）`,
      );
    }
    const match = line.match(TOP_LEVEL_KEY);
    if (!match) {
      throw new Error(`${label}: 第 ${i + 1} 行无法解析为顶层键值：${JSON.stringify(line)}`);
    }
    const key = match[1];
    const valueText = match[2] ?? '';

    if (key === 'files') {
      if (filesLineIndex !== -1) throw new Error(`${label}: 出现多个 files 键`);
      if (valueText.trim() !== '') {
        throw new Error(`${label}: 不支持内联/流式 files 写法（期望 electron-builder 的块序列）`);
      }
      filesLineIndex = i;
      i += 1;
      while (i < lines.length) {
        const itemLine = lines[i];
        if (itemLine.trim() === '') {
          i += 1;
          continue;
        }
        if (!/^[ \t]/.test(itemLine)) break;
        const start = itemLine.match(ITEM_START);
        if (!start) {
          throw new Error(
            `${label}: 第 ${i + 1} 行不是合法的 files 列表项：${JSON.stringify(itemLine)}`,
          );
        }
        const indent = start[1];
        if (itemIndent === null) itemIndent = indent;
        else if (indent !== itemIndent) {
          throw new Error(`${label}: 第 ${i + 1} 行 files 列表项缩进不一致`);
        }
        const fields = new Map();
        fields.set(start[2], parseScalar(start[3] ?? '', `${label}:${i + 1}`));
        const rawLines = [itemLine];
        i += 1;
        while (i < lines.length) {
          const contLine = lines[i];
          if (contLine.trim() === '') {
            i += 1;
            continue;
          }
          if (!/^[ \t]/.test(contLine)) break;
          const contIndent = (contLine.match(/^([ \t]*)/) ?? ['', ''])[1];
          if (contIndent.length <= indent.length) {
            // 同级缩进：只可能是下一个列表项；否则是格式异常。
            if (ITEM_START.test(contLine)) break;
            throw new Error(
              `${label}: 第 ${i + 1} 行在 files 条目内出现无法解析的缩进结构：${JSON.stringify(contLine)}`,
            );
          }
          const fieldMatch = contLine.match(ITEM_FIELD);
          if (!fieldMatch) {
            throw new Error(
              `${label}: 第 ${i + 1} 行无法解析为 files 条目的字段：${JSON.stringify(contLine)}`,
            );
          }
          if (fields.has(fieldMatch[2])) {
            throw new Error(`${label}: 第 ${i + 1} 行重复字段 ${fieldMatch[2]}`);
          }
          fields.set(fieldMatch[2], parseScalar(fieldMatch[3] ?? '', `${label}:${i + 1}`));
          rawLines.push(contLine);
          i += 1;
        }
        files.push({ fields, rawLines });
      }
      filesBlockEnd = i;
      continue;
    }

    if (topLevel.has(key)) throw new Error(`${label}: 重复的顶层键 ${key}`);
    topLevel.set(key, parseScalar(valueText, `${label}:${i + 1}`));
    i += 1;
  }

  if (filesLineIndex === -1) throw new Error(`${label}: 缺少 files 列表`);
  if (files.length === 0) throw new Error(`${label}: files 列表为空`);

  return {
    label,
    topLevel,
    files,
    // 注意：包含 `files:` 这一行，合并时才能保留块序列的键。
    beforeFiles: lines.slice(0, filesLineIndex + 1),
    afterFiles: lines.slice(filesBlockEnd),
    rawText: normalized,
  };
};

/** 从产物文件名识别架构标记（只认本仓实际使用的 x64 / arm64 命名）。 */
const archOf = (url) => {
  const isArm64 = /arm64|aarch64/i.test(url);
  const isX64 = /x64|amd64/i.test(url);
  if (isArm64 && isX64) return 'ambiguous';
  if (isArm64) return 'arm64';
  if (isX64) return 'x64';
  return 'unknown';
};

const isSafeArtifactUrl = (url) =>
  typeof url === 'string' &&
  url.length > 0 &&
  url !== '.' &&
  url !== '..' &&
  !url.includes('/') &&
  !url.includes('\\') &&
  path.posix.basename(url) === url;

/** 校验单份输入 feed 的结构、架构标记、版本与顶层 `path`/`sha512` 自洽性。 */
const validateInputFeed = (feed, spec, expectedVersion) => {
  const issues = [];
  const { label } = feed;

  const version = feed.topLevel.get('version') ?? '';
  if (!version) issues.push(`${label}: 缺少 version`);
  else if (expectedVersion && version !== expectedVersion) {
    issues.push(`${label}: version=${version} 与目标版本 ${expectedVersion} 不一致`);
  }

  const urlSet = new Set();
  for (const entry of feed.files) {
    const url = entry.fields.get('url') ?? '';
    const sha512 = entry.fields.get('sha512') ?? '';
    if (!url) {
      issues.push(`${label}: 存在缺少 url 的 files 条目`);
      continue;
    }
    if (!isSafeArtifactUrl(url)) {
      issues.push(`${label}: files 条目 url 不是安全的产物文件名：${JSON.stringify(url)}`);
      continue;
    }
    if (!sha512) issues.push(`${label}: files 条目 ${url} 缺少 sha512`);
    if (urlSet.has(url)) issues.push(`${label}: files 内出现重复 url：${url}`);
    urlSet.add(url);

    const arch = archOf(url);
    if (arch !== spec.arch) {
      issues.push(
        `${label}: 条目 ${url} 的架构标记为 ${arch}，与中间文件约定的 ${spec.arch} 不一致` +
          `（两腿 artifact 可能接错）`,
      );
    }

    const size = entry.fields.get('size');
    if (size !== undefined && size !== '' && !/^\d+$/.test(size)) {
      issues.push(`${label}: 条目 ${url} 的 size 不是非负整数：${JSON.stringify(size)}`);
    }
  }

  if (![...urlSet].some((url) => url.endsWith(spec.requiredUrlSuffix))) {
    issues.push(
      `${label}: 未找到 ${spec.arch} 的主产物（url 应以 ${spec.requiredUrlSuffix} 结尾）`,
    );
  }

  // 顶层 path/sha512 是 electron-updater 1.x 的兼容字段，必须与 files 自洽。
  const topPath = feed.topLevel.get('path');
  const topSha512 = feed.topLevel.get('sha512');
  if (topPath !== undefined && topPath !== '') {
    const matched = urlSet.has(topPath)
      ? feed.files.find((entry) => entry.fields.get('url') === topPath)
      : undefined;
    if (!matched) {
      issues.push(`${label}: 顶层 path=${JSON.stringify(topPath)} 不在 files 列表中`);
    } else if (topSha512 !== undefined && topSha512 !== '') {
      const entrySha512 = matched.fields.get('sha512') ?? '';
      if (entrySha512 !== topSha512) {
        issues.push(`${label}: 顶层 sha512 与 files 中 ${topPath} 的 sha512 不一致`);
      }
    }
  } else if (topSha512 !== undefined && topSha512 !== '') {
    issues.push(`${label}: 顶层有 sha512 但缺少 path，无法校验对应产物`);
  }

  return issues;
};

/** 流式计算文件 SHA-512（base64），与 electron-builder 写入 feed 的编码一致。 */
const sha512OfFile = (filePath) =>
  new Promise((resolve, reject) => {
    const hash = createHash('sha512');
    const stream = createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('base64')));
  });

/**
 * 校验并生成一组（一个平台）的合并 feed 文本；不写盘、不删文件。
 *
 * @param {{ dir: string, group: (typeof UPDATE_FEED_MERGES)[number], expectedVersion: string | null }} options
 */
const prepareMergedFeed = async ({ dir, group, expectedVersion }) => {
  const missing = group.inputs
    .map((spec) => spec.file)
    .filter((file) => !existsSync(path.join(dir, file)));
  if (missing.length > 0) {
    throw new Error(
      `${group.platform}: 缺少中间 feed ${missing.join('、')} —— 应由 build job 的` +
        `「Stage update feed for release merge」步骤产出；缺任何一份都不能合并` +
        `（否则会退化成单架构 feed，正是 NB-01/NB-02 的故障形态）`,
    );
  }

  const outputPath = path.join(dir, group.output);
  if (existsSync(outputPath)) {
    throw new Error(
      `${group.platform}: 已存在最终 feed ${group.output}，同时仍收到中间 feed ` +
        `${group.inputs.map((spec) => spec.file).join('、')} —— 拒绝覆盖` +
        `（避免把旧流程直接上传的同名 feed 混进来）`,
    );
  }

  const parsed = [];
  const issues = [];
  for (const spec of group.inputs) {
    let raw;
    try {
      raw = readFileSync(path.join(dir, spec.file), 'utf8');
    } catch (error) {
      throw new Error(
        `${spec.file}: 读取失败：${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const feed = parseUpdateFeed(raw, spec.file);
    issues.push(...validateInputFeed(feed, spec, expectedVersion));
    parsed.push({ spec, feed });
  }

  const primary = parsed[0];
  const primaryVersion = primary.feed.topLevel.get('version') ?? '';
  for (const { feed } of parsed.slice(1)) {
    const otherVersion = feed.topLevel.get('version') ?? '';
    if (otherVersion !== primaryVersion) {
      issues.push(
        `${feed.label}: version=${JSON.stringify(otherVersion)} 与主 feed ` +
          `${primary.feed.label} 的 ${JSON.stringify(primaryVersion)} 不一致（两腿可能来自不同版本）`,
      );
    }
  }

  // 合并 files：主 feed 在前，其余按 UPDATE_FEED_MERGES 顺序追加；跨 feed 去重。
  const seen = new Map();
  const mergedEntries = [];
  for (const { feed } of parsed) {
    for (const entry of feed.files) {
      const url = entry.fields.get('url');
      if (!url) continue; // validateInputFeed 已记录
      if (seen.has(url)) {
        issues.push(
          `重复条目 ${url}：同时出现在 ${seen.get(url)} 与 ${feed.label}` +
            `（两腿 artifact 可能接错/重复上传）`,
        );
        continue;
      }
      seen.set(url, feed.label);
      mergedEntries.push({ entry, feed });
    }
  }

  if (issues.length > 0) {
    throw new Error(`${group.platform}: feed 校验未通过\n  - ${issues.join('\n  - ')}`);
  }

  // 校验 feed 引用的每个产物都真实存在，且 sha512/size 与 feed 一致（NB-15）。
  const payloadIssues = [];
  for (const { entry, feed } of mergedEntries) {
    const url = entry.fields.get('url');
    const payloadPath = path.join(dir, url);
    if (!existsSync(payloadPath) || !statSync(payloadPath).isFile()) {
      payloadIssues.push(`${feed.label}: feed 引用的产物不在发布目录中：${url}`);
      continue;
    }
    const actualSize = statSync(payloadPath).size;
    const declaredSize = entry.fields.get('size');
    if (declaredSize !== undefined && declaredSize !== '' && Number(declaredSize) !== actualSize) {
      payloadIssues.push(
        `产物 ${url} 大小与 feed 不一致：feed=${declaredSize}，实际=${actualSize}`,
      );
    }
    const actualSha512 = await sha512OfFile(payloadPath);
    if (entry.fields.get('sha512') !== actualSha512) {
      payloadIssues.push(`产物 ${url} 的 sha512 与 feed 不一致（feed 可能来自另一次构建）`);
    }
  }
  if (payloadIssues.length > 0) {
    throw new Error(`${group.platform}: 产物校验未通过\n  - ${payloadIssues.join('\n  - ')}`);
  }

  // 拼接：主 feed 的 files 条目在前，其它 feed 的条目追加在后；其余顶层内容沿用主 feed。
  const mergedRawLines = parsed.flatMap(({ feed }) =>
    feed.files.flatMap((entry) => entry.rawLines),
  );
  const outputLines = [...primary.feed.beforeFiles, ...mergedRawLines, ...primary.feed.afterFiles];
  const text = `${outputLines.join('\n')}\n`;

  // 落盘前自检：重新解析合并结果，确认条目没有在拼接中丢失/重复/变形。
  const reparsed = parseUpdateFeed(text, group.output);
  const reparsedUrls = reparsed.files.map((entry) => entry.fields.get('url'));
  const expectedUrls = mergedEntries.map(({ entry }) => entry.fields.get('url'));
  if (
    reparsedUrls.length !== expectedUrls.length ||
    reparsedUrls.some((url, index) => url !== expectedUrls[index])
  ) {
    throw new Error(
      `${group.platform}: 合并后的 ${group.output} 条目与预期不一致（内部错误，拒绝落盘）`,
    );
  }
  if ((reparsed.topLevel.get('version') ?? '') !== primaryVersion) {
    throw new Error(
      `${group.platform}: 合并后的 ${group.output} version 与主 feed 不一致（内部错误，拒绝落盘）`,
    );
  }
  for (const spec of group.inputs) {
    if (!reparsedUrls.some((url) => url.endsWith(spec.requiredUrlSuffix))) {
      throw new Error(
        `${group.platform}: 合并后的 ${group.output} 缺少 ${spec.arch} 主产物（${spec.requiredUrlSuffix}）`,
      );
    }
  }

  return { group, outputPath, text, urls: reparsedUrls, version: primaryVersion };
};

/**
 * 合并发布目录里的 4 份中间 feed，生成最终 `latest.yml` / `latest-mac.yml` 并删除中间文件。
 *
 * 所有平台都通过校验后才写盘，随后才删除中间文件；任一步失败都不会留下半成品。
 *
 * @param {{ dir: string, version?: string | null }} options
 */
export const mergeReleaseUpdateFeeds = async ({ dir, version = null }) => {
  if (!dir || typeof dir !== 'string') throw new Error('缺少产物目录参数');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    throw new Error(`产物目录不存在或不是目录：${dir}（应在下载 artifact 之后运行）`);
  }

  const prepared = [];
  for (const group of UPDATE_FEED_MERGES) {
    prepared.push(await prepareMergedFeed({ dir, group, expectedVersion: version }));
  }

  const versions = [...new Set(prepared.map((item) => item.version))];
  if (versions.length > 1) {
    throw new Error(`各平台 feed 的 version 不一致：${versions.join('、')}`);
  }

  const written = [];
  try {
    for (const item of prepared) {
      writeFileSync(item.outputPath, item.text, 'utf8');
      written.push(item.outputPath);
    }
  } catch (error) {
    for (const file of written) {
      try {
        unlinkSync(file);
      } catch {
        // 清理失败不掩盖原始错误
      }
    }
    throw error;
  }

  // 写盘成功后再删中间文件；删不掉就让 job 失败（不能把中间文件一起发布出去）。
  const removed = [];
  for (const item of prepared) {
    for (const spec of item.group.inputs) {
      unlinkSync(path.join(dir, spec.file));
      removed.push(spec.file);
    }
  }

  return { groups: prepared, removed };
};

const parseCliArgs = (argv) => {
  let dirArg = null;
  let versionArg = null;
  for (const arg of argv.slice(2)) {
    if (arg === '--help' || arg === '-h') {
      console.log(
        '用法: node scripts/merge-release-update-feeds.mjs [产物目录=release-artifacts] [--version=vX.Y.Z]',
      );
      process.exit(0);
    }
    if (arg.startsWith('--version=')) {
      versionArg = arg.slice('--version='.length);
    } else if (arg.startsWith('--')) {
      throw new Error(`未知参数：${arg}`);
    } else if (dirArg === null) {
      dirArg = arg;
    } else {
      throw new Error(`多余的参数：${arg}`);
    }
  }
  const envVersion = process.env.GITHUB_REF_NAME
    ? process.env.GITHUB_REF_NAME.replace(/^v/, '')
    : '';
  const expectedVersion = (versionArg || envVersion || '').replace(/^v/, '') || null;
  return {
    dir: path.resolve(ROOT, dirArg || 'release-artifacts'),
    version: expectedVersion,
  };
};

const main = async () => {
  try {
    const { dir, version } = parseCliArgs(process.argv);
    const result = await mergeReleaseUpdateFeeds({ dir, version });
    const summary = result.groups
      .map(({ group, urls }) => `${group.output}（files: ${urls.length}）`)
      .join('、');
    console.log(`✅ 更新 feed 已合并：${summary}`);
    console.log(`   已删除中间文件：${result.removed.join('、')}`);
    console.log(
      `   最终更新元数据：${UPDATE_FEED_OUTPUTS.join('、')}（Linux 的 latest-linux*.yml 保持原样）；` +
        '发布产物仍应为 22 个（18 平台产物 + 4 元数据）',
    );
  } catch (error) {
    console.error('❌ 更新 feed 合并未通过');
    console.error('');
    console.error(`  ${error instanceof Error ? error.message : String(error)}`);
    console.error('');
    console.error('  ⚠️ 不要为了让发布通过而放宽校验：缺中间 feed / 重复条目 / 架构错位 /');
    console.error('     版本或哈希不一致，都意味着某个架构会下错包或根本找不到包。');
    process.exitCode = 1;
  }
};

const isDirectRun =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  await main();
}
