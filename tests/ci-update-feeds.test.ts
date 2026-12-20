import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * CI 更新 feed 合并 + 发布身份守卫（v2.0.1，NB-01 / NB-02 / NB-15）。
 *
 * ## 为什么用源码级守卫而不是「跑一遍 workflow」
 *
 * `build.yml` 的 build / release job 只在推 tag 时执行；单测阶段跑不到。
 * 但这次要修的正是「build 腿上传了什么」与「release job 合并了什么」的**接线**，
 * 接错任何一处都会重新变成：
 *   - Windows arm64 拿到只含 x64 的 `latest.yml`（NB-01）；
 *   - macOS x64 的 `latest-mac.yml` 被丢弃（NB-02）；
 *   - 发布清单里的 4 个元数据与 build 端中间文件对不上（22 个产物被破坏）。
 *
 * 因此这里把「build 矩阵 → 中间名 → release 合并步骤 → 清单守卫 → Create Release」
 * 这条链逐段钉住，并与 `scripts/merge-release-update-feeds.mjs` 的约定做交叉校验。
 *
 * 行为测试在 `tests/merge-release-update-feeds.test.ts`；这里只守 CI 接线与发布身份。
 */

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workflowPath = path.join(repoRoot, '.github', 'workflows', 'build.yml');
const mergeScriptPath = path.join(repoRoot, 'scripts', 'merge-release-update-feeds.mjs');

const workflow = readFileSync(workflowPath, 'utf8');
const mergeModule = await import('../scripts/merge-release-update-feeds.mjs');
const manifest = await import('../scripts/release-asset-manifest.mjs');

/** 取出一个 step 的正文（从 `- name:` 到下一个同级 `- name:` 之前）。 */
const stepBlock = (name: string): string => {
  const marker = `- name: ${name}`;
  const start = workflow.indexOf(marker);
  assert.notEqual(start, -1, `build.yml 缺少步骤「${name}」`);
  const rest = workflow.slice(start);
  const end = rest.indexOf('\n      - name:', 1);
  return end === -1 ? rest : rest.slice(0, end);
};

/** `build` job 的矩阵文本（从 `matrix:` 到 `steps:` 之前）。 */
const matrixText = (() => {
  const start = workflow.indexOf('      matrix:');
  assert.notEqual(start, -1, 'build.yml 里找不到 build 矩阵');
  const end = workflow.indexOf('\n    steps:', start);
  assert.notEqual(end, -1, 'build.yml 里找不到 build 矩阵后的 steps');
  return workflow.slice(start, end);
})();

/** 按 `- os:` 切出 6 条构建腿。 */
const legBlocks = matrixText.split(/\n(?=          - os: )/).slice(1);
assert.equal(legBlocks.length, 6, `build 矩阵应有 6 条构建腿，实际解析到 ${legBlocks.length} 条`);

const legOf = (artifactName: string): string => {
  const leg = legBlocks.find((block) => block.includes(`artifact_name: ${artifactName}`));
  assert.ok(leg, `build 矩阵里找不到 ${artifactName}`);
  return leg;
};

/** 读取单行标量字段值（去掉两端引号）。 */
const fieldOf = (block: string, key: string): string => {
  const match = block.match(new RegExp(`^\\s*${key}:\\s*(.*)$`, 'm'));
  return match ? match[1].trim().replace(/^['"]|['"]$/g, '') : '';
};

/** 读取块标量（`key: |`）下的所有非空行。 */
const blockScalar = (text: string, key: string): string[] => {
  const lines = text.split('\n');
  const idx = lines.findIndex((line) => new RegExp(`^\\s*${key}:\\s*\\|\\s*$`).test(line));
  if (idx === -1) return [];
  const indent = (lines[idx].match(/^(\s*)/) as RegExpMatchArray)[1].length;
  const out: string[] = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '') continue;
    const ind = (line.match(/^(\s*)/) as RegExpMatchArray)[1].length;
    if (ind <= indent) break;
    out.push(line.trim());
  }
  return out;
};

/** 四条带 feed 的构建腿的预期接线：源 feed → 唯一中间名。 */
const FEED_LEGS = [
  {
    artifactName: 'YanMusic-Windows-x64',
    source: 'release/latest.yml',
    intermediate: 'release/latest-win-x64.yml',
    bare: 'release/latest.yml',
    payloadGlobs: ['release/YanMusic-*-Windows-Setup-x64.exe'],
  },
  {
    artifactName: 'YanMusic-Windows-arm64',
    source: 'release/latest.yml',
    intermediate: 'release/latest-win-arm64.yml',
    bare: 'release/latest.yml',
    payloadGlobs: ['release/YanMusic-*-Windows-Setup-arm64.exe'],
  },
  {
    artifactName: 'YanMusic-macOS-arm64',
    source: 'release/latest-mac.yml',
    intermediate: 'release/latest-mac-arm64.yml',
    bare: 'release/latest-mac.yml',
    payloadGlobs: ['release/YanMusic-*.zip', 'release/YanMusic-*.dmg'],
  },
  {
    artifactName: 'YanMusic-macOS-x64',
    source: 'release/latest-mac.yml',
    intermediate: 'release/latest-mac-x64.yml',
    bare: 'release/latest-mac.yml',
    payloadGlobs: ['release/YanMusic-*.zip', 'release/YanMusic-*.dmg'],
  },
];

test('NB-01/NB-02：build 各腿上传唯一中间 feed，不再直接上传同名 latest.yml / latest-mac.yml', () => {
  for (const item of FEED_LEGS) {
    const leg = legOf(item.artifactName);

    assert.equal(
      fieldOf(leg, 'update_feed_source'),
      item.source,
      `${item.artifactName} 的 update_feed_source 应为 ${item.source}`,
    );
    assert.equal(
      fieldOf(leg, 'update_feed_artifact'),
      item.intermediate,
      `${item.artifactName} 的 update_feed_artifact 应为唯一中间名 ${item.intermediate}`,
    );

    const globs = blockScalar(leg, 'artifact_glob');
    assert.ok(
      globs.includes(item.intermediate),
      `${item.artifactName} 的 artifact_glob 必须上传中间 feed ${item.intermediate} —— ` +
        '否则 release job 缺少该架构的 feed，合并会 fail-closed',
    );
    assert.ok(
      !globs.includes(item.bare),
      `${item.artifactName} 不得再直接上传同名 ${item.bare}：两条腿同名 feed 会在 ` +
        'download-artifact 合并时后写覆盖先写，这正是 NB-01/NB-02 的根因',
    );
    for (const payloadGlob of item.payloadGlobs) {
      assert.ok(
        globs.includes(payloadGlob),
        `${item.artifactName} 的 artifact_glob 不应丢掉平台产物 ${payloadGlob}`,
      );
    }
  }

  // build 矩阵使用的中间名必须与合并脚本约定逐一对应（防止两边各自改名）。
  const matrixIntermediates = FEED_LEGS.map((item) =>
    item.intermediate.replace(/^release\//, ''),
  ).sort();
  assert.deepEqual(
    matrixIntermediates,
    [...mergeModule.UPDATE_FEED_INTERMEDIATES].sort(),
    'build.yml 的中间 feed 名与 scripts/merge-release-update-feeds.mjs 的约定必须一致',
  );
});

test('NB-01/NB-02：Linux 仍按架构上传 latest-linux*.yml，不参与 feed 合并', () => {
  const linuxX64 = legOf('YanMusic-Linux-x64');
  const linuxArm64 = legOf('YanMusic-Linux-arm64');

  // 显式留空（而不是省略字段）：避免 `if: matrix.update_feed_source != ''` 的语义依赖缺失键。
  for (const [artifactName, leg] of [
    ['YanMusic-Linux-x64', linuxX64],
    ['YanMusic-Linux-arm64', linuxArm64],
  ] as const) {
    assert.match(
      leg,
      /^\s*update_feed_source:\s*''\s*$/m,
      `${artifactName} 应显式写 update_feed_source: ''（Linux feed 已按架构命名）`,
    );
    assert.match(
      leg,
      /^\s*update_feed_artifact:\s*''\s*$/m,
      `${artifactName} 应显式写 update_feed_artifact: ''`,
    );
  }

  const globsX64 = blockScalar(linuxX64, 'artifact_glob');
  const globsArm64 = blockScalar(linuxArm64, 'artifact_glob');
  assert.ok(globsX64.includes('release/latest-linux.yml'), 'Linux x64 仍应上传 latest-linux.yml');
  assert.ok(
    globsArm64.includes('release/latest-linux-arm64.yml'),
    'Linux arm64 仍应上传 latest-linux-arm64.yml',
  );
  for (const intermediate of mergeModule.UPDATE_FEED_INTERMEDIATES) {
    assert.ok(!globsX64.includes(`release/${intermediate}`), `Linux x64 不应上传 ${intermediate}`);
    assert.ok(
      !globsArm64.includes(`release/${intermediate}`),
      `Linux arm64 不应上传 ${intermediate}`,
    );
  }
  // Linux 的 12 个平台产物（6 个 x64 + 6 个 arm64）不能被合并逻辑影响。
  for (const glob of [
    'release/YanMusic-*.AppImage',
    'release/YanMusic-*.deb',
    'release/YanMusic-*.pacman',
    'release/YanMusic-*.pkg.tar.zst',
    'release/YanMusic-*.rpm',
    'release/YanMusic-*.tar.gz',
  ]) {
    assert.ok(globsX64.includes(glob), `Linux x64 artifact_glob 缺 ${glob}`);
    assert.ok(globsArm64.includes(glob), `Linux arm64 artifact_glob 缺 ${glob}`);
  }
});

test('NB-01/NB-02：build job 把本腿 feed 复制为唯一中间名，缺 feed 即失败', () => {
  const step = stepBlock('Stage update feed for release merge');
  assert.match(
    step,
    /if:\s*matrix\.update_feed_source\s*!=\s*''/,
    '复制步骤只应在带 feed 的腿执行（Linux 的 update_feed_source 为空）',
  );
  assert.match(step, /matrix\.update_feed_source/, '应使用 matrix.update_feed_source 作为源');
  assert.match(step, /matrix\.update_feed_artifact/, '应使用 matrix.update_feed_artifact 作为目标');
  assert.match(step, /cp\s+"\$SOURCE"\s+"\$TARGET"/, '应把源 feed 复制为唯一中间名');
  assert.match(step, /! -f "\$SOURCE"/, '源 feed 缺失时必须显式失败（不能静默上传空集合）');
  assert.match(step, /exit 1/, '源 feed 缺失时必须非 0 退出');
  assert.match(step, /SOURCE", "TARGET|"\$SOURCE" = "\$TARGET"/, '应防止源与目标同名');

  // 位置：必须在 Build desktop app（产出 feed）之后、Upload build artifacts（上传）之前。
  const buildIdx = workflow.indexOf('- name: Build desktop app');
  const stageIdx = workflow.indexOf('- name: Stage update feed for release merge');
  const uploadIdx = workflow.indexOf('- name: Upload build artifacts');
  assert.ok(buildIdx !== -1 && stageIdx !== -1 && uploadIdx !== -1);
  assert.ok(
    buildIdx < stageIdx && stageIdx < uploadIdx,
    'Stage update feed 必须排在 Build desktop app 之后、Upload build artifacts 之前',
  );
});

test('NB-01/NB-02/NB-15：release job 在下载产物后、清单守卫前合并 feed，再建 Release', () => {
  const releaseIdx = workflow.indexOf('\n  release:');
  const notifyIdx = workflow.indexOf('\n  notify:');
  const downloadIdx = workflow.indexOf('- name: Download all build artifacts');
  const listIdx = workflow.indexOf('- name: List downloaded artifacts');
  const mergeIdx = workflow.indexOf('- name: Merge update feeds for all architectures');
  const manifestIdx = workflow.indexOf('- name: Check release artifact manifest');
  const createIdx = workflow.indexOf('- name: Create Release');
  for (const [label, idx] of [
    ['release job', releaseIdx],
    ['notify job', notifyIdx],
    ['Download all build artifacts', downloadIdx],
    ['List downloaded artifacts', listIdx],
    ['Merge update feeds for all architectures', mergeIdx],
    ['Check release artifact manifest', manifestIdx],
    ['Create Release', createIdx],
  ] as const) {
    assert.notEqual(idx, -1, `build.yml 里找不到「${label}」`);
  }
  assert.ok(
    releaseIdx < downloadIdx &&
      downloadIdx < listIdx &&
      listIdx < mergeIdx &&
      mergeIdx < manifestIdx &&
      manifestIdx < createIdx &&
      createIdx < notifyIdx,
    '合并步骤必须位于 release job 内、下载产物之后、清单守卫与 Create Release 之前',
  );

  const step = stepBlock('Merge update feeds for all architectures');
  assert.match(
    step,
    /node scripts\/merge-release-update-feeds\.mjs release-artifacts/,
    'release job 必须调用合并脚本，并以 release-artifacts 为目录',
  );
  assert.match(
    step,
    /--version="\$\{GITHUB_REF_NAME\}"/,
    '应把目标 tag 版本传给合并脚本（校验 feed version 与发布版本一致）',
  );

  // release job 不安装依赖：合并步骤之前的步骤不得出现 pnpm/npm install。
  const releaseJob = workflow.slice(releaseIdx, notifyIdx);
  const beforeMerge = releaseJob.slice(
    0,
    releaseJob.indexOf('- name: Merge update feeds for all architectures'),
  );
  assert.doesNotMatch(
    beforeMerge,
    /\b(?:pnpm|npm)\s+(?:install|i|ci)\b/,
    'release job 不应安装依赖（合并脚本只能用 Node 内置模块）',
  );
});

test('NB-01/NB-02：Create Release 以 RELEASE_TOKEN 优先（作者 MmlwrYan），缺省回退 GITHUB_TOKEN', () => {
  const step = stepBlock('Create Release');
  // softprops/action-gh-release 的 token 输入；`||` 是 GitHub Actions 的兜底表达式。
  assert.match(
    step,
    /\btoken:\s*\$\{\{\s*secrets\.RELEASE_TOKEN\s*\|\|\s*secrets\.GITHUB_TOKEN\s*\}\}/,
    'Create Release 必须传 token: secrets.RELEASE_TOKEN || secrets.GITHUB_TOKEN —— ' +
      '否则 Release 作者仍是 github-actions[bot]',
  );
  // 兼容 action 读取 GITHUB_TOKEN 环境变量的分支：两处必须指向同一个值。
  assert.match(
    step,
    /\bGITHUB_TOKEN:\s*\$\{\{\s*secrets\.RELEASE_TOKEN\s*\|\|\s*secrets\.GITHUB_TOKEN\s*\}\}/,
    'Create Release 的 GITHUB_TOKEN 环境变量也应优先使用 RELEASE_TOKEN',
  );
  assert.ok(
    !step.includes('GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}'),
    'Create Release 不得只传默认 GITHUB_TOKEN（那样作者是 bot）',
  );
});

test('NB-01/NB-02：最终元数据仍是 4 个；中间 feed 不得进入发布清单（否则不是 22 个产物）', () => {
  assert.deepEqual(
    [...manifest.EXPECTED_METADATA].sort(),
    ['latest-linux-arm64.yml', 'latest-linux.yml', 'latest-mac.yml', 'latest.yml'].sort(),
    '最终元数据清单必须保持 4 个且文件名不变',
  );
  assert.equal(manifest.EXPECTED_TOTAL, 22, '最终发布产物必须仍是 22 个（18 payload + 4 元数据）');

  for (const output of mergeModule.UPDATE_FEED_OUTPUTS) {
    assert.ok(
      manifest.EXPECTED_METADATA.includes(output),
      `合并脚本产出的 ${output} 必须是发布清单里的最终元数据`,
    );
  }
  for (const intermediate of mergeModule.UPDATE_FEED_INTERMEDIATES) {
    assert.ok(
      !manifest.EXPECTED_METADATA.includes(intermediate),
      `中间 feed ${intermediate} 不得进入发布清单（合并后必须删除）`,
    );
    assert.ok(
      !manifest.EXPECTED_PAYLOAD_SUFFIXES.includes(intermediate),
      `中间 feed ${intermediate} 不得被当成平台产物`,
    );
  }
});

test('release job 约束：合并脚本只使用 Node 内置模块（无 pnpm install 也能跑）', () => {
  const source = readFileSync(mergeScriptPath, 'utf8');
  // 允许 import 跨多行（prettier 会把较长的 `import { a, b, c } from ...` 折行）。
  const imports = [...source.matchAll(/^import[\s\S]*?from\s+['"]([^'"]+)['"];$/gm)].map(
    (match) => match[1],
  );
  assert.ok(imports.length >= 4, `解析到的 import 过少（${imports.length}），守卫可能失效`);
  assert.deepEqual(
    imports.filter((spec) => !spec.startsWith('node:')),
    [],
    '合并脚本不得 import 第三方模块：release job 不安装依赖，只能使用 Node 内置模块',
  );
  assert.doesNotMatch(source, /\brequire\s*\(/, '合并脚本不得用 require 加载外部模块');
});
