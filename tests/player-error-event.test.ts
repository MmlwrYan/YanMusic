import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * 源码使用打包器风格的「无扩展名相对导入」（如 `./logger`），node 原生 ESM 不会自动补 `.ts`；
 * 这里只补这一种形态，其余解析仍交给 node 默认实现。不改生产源码的导入写法。
 */
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL?.startsWith('file:') &&
      (specifier.startsWith('./') || specifier.startsWith('../')) &&
      !path.extname(specifier)
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const candidate = path.resolve(parentDir, `${specifier}.ts`);
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

/**
 * v2.0.1 · AE-P0-1：mpv 错误事件必须真正到达失败处理。
 *
 * ## 缺陷回顾
 *
 * `PlayerEngine` 把 mpv 的 `END_FILE(reason=error)` 包装成 `new Event('error')`
 * 派发给 store；这个合成事件既没有 `detail` 也不是 `isTrusted`，被 store 的
 * `if (event && !event.isTrusted && !(event as any)?.detail) return;` 守卫整条吞掉。
 * 结果是 URL 失效/解码失败时：候选回退、失败提示、自动跳过错误、自动切歌全部失效，
 * 失败曲目还会被写成「正在播放」并污染历史/听歌档案。
 *
 * ## 本文件守护的契约
 *
 * 1. `END_FILE(error)` 派发的 error 事件必须携带可识别的 `detail.type`；
 * 2. store 侧守卫（`getPlaybackErrorDetail`）接受这种事件；
 * 3. 无 detail 的合成 `new Event('error')` 仍被拒绝（防伪造事件回退）；
 * 4. `eof` / `stop` 不被误报为失败；
 * 5. `mpv.onError`（`mpv:error` 通道）当前没有生产方，不并入播放失败处理。
 *
 * ⚠️ 本文件通过 mock `window.electron.mpv` 后动态 import 真实 `PlayerEngine` 驱动。
 */

interface FakeMpvHandler {
  (...args: any[]): void;
}

const handlers: Record<string, FakeMpvHandler[]> = {
  timeUpdate: [],
  durationChange: [],
  fileLoaded: [],
  stateChange: [],
  playbackEnd: [],
  error: [],
  stall: [],
};

const on = (name: string) => (fn: FakeMpvHandler) => {
  handlers[name].push(fn);
  return () => {
    const index = handlers[name].indexOf(fn);
    if (index >= 0) handlers[name].splice(index, 1);
  };
};

const fakeMpv = {
  onTimeUpdate: on('timeUpdate'),
  onDurationChange: on('durationChange'),
  onFileLoaded: on('fileLoaded'),
  onStateChange: on('stateChange'),
  onPlaybackEnd: on('playbackEnd'),
  onError: on('error'),
  onStall: on('stall'),
};

(globalThis as any).window = {
  electron: {
    mpv: fakeMpv,
    // 让 renderer logger 走无副作用分支，避免测试输出里混入 mpv error 日志
    log: { info() {}, warn() {}, error() {}, debug() {}, verbose() {} },
  },
  setTimeout: (...args: any[]) => (globalThis as any).setTimeout(...args),
  clearTimeout: (...args: any[]) => (globalThis as any).clearTimeout(...args),
};

const { PlayerEngine, createPlaybackErrorEvent, getPlaybackErrorDetail } =
  await import('../src/renderer/utils/player.ts');

const emit = (name: string, ...args: any[]) => {
  for (const handler of [...handlers[name]]) handler(...args);
};

const createEngine = () => {
  for (const key of Object.keys(handlers)) handlers[key].length = 0;
  const engine = new PlayerEngine();
  const observed = {
    errors: [] as Event[],
    ended: 0,
    play: 0,
    pause: 0,
    fileLoaded: 0,
  };
  engine.setEvents({
    error: (event: Event) => observed.errors.push(event),
    ended: () => {
      observed.ended += 1;
    },
    play: () => {
      observed.play += 1;
    },
    pause: () => {
      observed.pause += 1;
    },
    fileLoaded: () => {
      observed.fileLoaded += 1;
    },
  });
  return { engine, observed };
};

test('AE-P0-1：END_FILE(error) 派发带 detail 的 CustomEvent，能被 store 守卫识别', () => {
  const { observed } = createEngine();

  emit('playbackEnd', 'error');

  assert.equal(observed.errors.length, 1, 'END_FILE(error) 必须触发一次 error 回调');
  const event = observed.errors[0] as CustomEvent;
  assert.equal(event.type, 'error');
  assert.equal(event.isTrusted, false, '合成事件 isTrusted 仍为 false（不能只靠 isTrusted）');
  assert.ok(event.detail, '失败事件必须携带 detail，否则会被 store 守卫吞掉');
  assert.equal(event.detail.type, 'mpv-load-error');
  assert.equal(event.detail.reason, 'error');

  const detail = getPlaybackErrorDetail(event);
  assert.ok(detail, 'store 守卫必须接受 PlayerEngine 派发的失败事件');
  assert.equal(detail?.type, 'mpv-load-error');
  assert.equal(detail?.reason, 'error');
});

test('AE-P0-1：无 detail 的合成 Event 仍被守卫拒绝（防伪造事件回退）', () => {
  assert.equal(
    getPlaybackErrorDetail(new Event('error')),
    null,
    '旧实现正是发这种无 detail 的合成 Event；守卫必须继续拒绝它',
  );
  assert.equal(
    getPlaybackErrorDetail(new CustomEvent('error', { detail: { type: '   ' } })),
    null,
    'detail.type 为空/空白时不可识别',
  );
  assert.equal(getPlaybackErrorDetail(null), null);
  assert.equal(getPlaybackErrorDetail(undefined), null);
});

test('AE-P0-1：受信任的原生 error 事件保持旧守卫的兼容语义', () => {
  const trusted = { isTrusted: true, type: 'error' } as unknown as Event;
  const detail = getPlaybackErrorDetail(trusted);
  assert.ok(detail, '旧守卫允许 trusted 事件，不应收紧成回归');
  assert.equal(detail?.type, 'error');
});

test('AE-P0-1：createPlaybackErrorEvent 保留 reason/message 等上下文', () => {
  const event = createPlaybackErrorEvent({
    type: 'mpv-load-error',
    reason: 'error',
    message: 'Failed to open stream',
  });
  const detail = getPlaybackErrorDetail(event);
  assert.deepEqual(detail, {
    type: 'mpv-load-error',
    reason: 'error',
    message: 'Failed to open stream',
  });
});

test('AE-P0-1：eof 仍走 ended，stop 不误报为播放失败', () => {
  const { observed } = createEngine();

  emit('playbackEnd', 'eof');
  assert.equal(observed.ended, 1);
  assert.equal(observed.errors.length, 0, '自然播完不得被当成失败');

  emit('playbackEnd', 'stop');
  assert.equal(observed.ended, 1, 'END_FILE(stop)（切歌/停止）不是播完');
  assert.equal(observed.errors.length, 0, 'END_FILE(stop) 不得误报为播放失败');
});

test('AE-P0-1：mpv.onError（mpv:error 通道）当前不并入播放失败处理', () => {
  // 主进程 controller 的 'error' 事件只来自 native PlayerEvent::error，而后者从未构造；
  // 因此 renderer 侧 onError 目前没有生产方，也没有证据表明它只对应播放失败。
  // 真正的加载/解码失败由 END_FILE(error) 覆盖；若后续 native 接线，需重新评估语义。
  const { observed } = createEngine();
  emit('error', 'some mpv log-ish error');

  assert.equal(
    observed.errors.length,
    0,
    'onError 不得直接触发失败曲目处理（避免把非播放错误误报为播放失败）',
  );
});

test('AE-P0-1：state-change 的 play/pause 桥保持原语义', () => {
  const { observed } = createEngine();
  emit('stateChange', { playing: true });
  emit('stateChange', { paused: true });
  assert.equal(observed.play, 1);
  assert.equal(observed.pause, 1);
  assert.equal(observed.errors.length, 0);
});
