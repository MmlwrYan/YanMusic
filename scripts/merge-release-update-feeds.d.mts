/**
 * `scripts/merge-release-update-feeds.mjs` 的类型声明。
 *
 * 与 `scripts/release-asset-manifest.d.mts` 同一做法：仓库里的 `.mjs` 脚本若被
 * `.ts` 测试 import，就配一份 `.d.mts`，让 `vue-tsc --noEmit` 能通过，
 * 同时不引入「把脚本改写成 TypeScript」这种更大改动。
 */

/** 单个中间 feed 的描述。 */
export interface UpdateFeedInputSpec {
  /** 该中间 feed 对应的架构（用于校验条目文件名里的架构标记）。 */
  arch: 'x64' | 'arm64';
  /** build job 上传的中间 feed 文件名。 */
  file: string;
  /** 该腿必须包含的主产物后缀（防止两腿 artifact 接错）。 */
  requiredUrlSuffix: string;
}

/** 一个平台需要合并的 feed 组；`inputs[0]` 为主 feed。 */
export interface UpdateFeedMergeGroup {
  platform: string;
  /** 合并后生成的最终 feed 文件名。 */
  output: string;
  inputs: UpdateFeedInputSpec[];
}

/** 需要合并的 feed 组（Windows：x64 → arm64；macOS：arm64 → x64）。 */
export declare const UPDATE_FEED_MERGES: readonly UpdateFeedMergeGroup[];

/** build job 上传、合并后删除的 4 个中间 feed 文件名。 */
export declare const UPDATE_FEED_INTERMEDIATES: readonly string[];

/** 合并脚本产出的最终 feed 文件名。 */
export declare const UPDATE_FEED_OUTPUTS: readonly string[];

/** `files` 列表里的一个条目（保留原始行，便于合并时原样拼接）。 */
export interface ParsedFeedEntry {
  fields: Map<string, string>;
  rawLines: string[];
}

/** 解析后的更新 feed。 */
export interface ParsedUpdateFeed {
  label: string;
  topLevel: Map<string, string>;
  files: ParsedFeedEntry[];
  /** `files:` 行及其之前的内容（含 `files:` 键本身）。 */
  beforeFiles: string[];
  /** `files` 块之后的内容。 */
  afterFiles: string[];
  rawText: string;
}

/** 解析 electron-builder 生成的更新 feed（顶层标量映射 + 一个 `files` 块序列）。 */
export declare function parseUpdateFeed(rawText: string, label?: string): ParsedUpdateFeed;

/** 单个平台已校验、待落盘的合并结果。 */
export interface PreparedMergedFeed {
  group: UpdateFeedMergeGroup;
  outputPath: string;
  text: string;
  urls: string[];
  version: string;
}

/** 合并结果。 */
export interface MergeReleaseUpdateFeedsResult {
  groups: PreparedMergedFeed[];
  /** 已删除的中间 feed 文件名。 */
  removed: string[];
}

/** 合并发布目录里的 4 份中间 feed，生成最终 feed 并删除中间文件（全部校验通过才落盘）。 */
export declare function mergeReleaseUpdateFeeds(options: {
  dir: string;
  version?: string | null;
}): Promise<MergeReleaseUpdateFeedsResult>;
