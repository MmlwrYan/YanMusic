/**
 * 播放历史 / 听歌档案写入闸门（v2.0.1 · AE-P0-1）。
 *
 * ## 为什么需要它
 *
 * 旧实现在 `playTrack` 里 `engine.play()` resolve 后立刻写本地历史与听歌档案。
 * 但默认淡入路径（`mpv:play-with-fade`）在文件真正加载/解码前就会返回，于是
 * 加载/解码失败的曲目也会被写进历史；失败事件随后被 error 守卫吞掉时，用户
 * 看到的是「正在播放」的假状态 + 被污染的历史/听歌档案。
 *
 * ## 约定
 *
 * - 每次 `playTrack`（含候选回退）开启一次「播放尝试」：`begin()`。
 * - 只有真实播放进度到达（store 收到首个有效 `timeUpdate`）才调用 `markStarted()`；
 *   每次尝试至多记录一次，重复调用不会重复写。
 * - 进入失败态（`applyFailedPlaybackState`）调用 `markFailed()`：此后到达的进度、
 *   以及 file-ready 超时后才返回的 `playTrack` 续写都不再记录。
 *
 * 本模块刻意不依赖 Vue / Pinia / Electron，便于用 `node --test` 直接驱动。
 */

export interface PlaybackHistoryAttempt<TSong> {
  /** 开启本次尝试时的 playbackRequestSeq，用于判断迟到的续写是否仍属于本次尝试 */
  requestSeq: number;
  trackId: string;
  song: TSong;
}

export interface PlaybackHistoryGate<TSong> {
  /** 开启一次新的播放尝试（重置「已记录 / 已失败」标记） */
  begin: (attempt: PlaybackHistoryAttempt<TSong>) => void;
  /** 播放确认开始：当前曲目仍是本次尝试且尚未记录/失败时，恰好记录一次 */
  markStarted: (currentTrackId: string | number | null | undefined) => boolean;
  /** 本次尝试进入失败态：此后不得再记录 */
  markFailed: (currentTrackId: string | number | null | undefined) => void;
  /** 清除当前尝试（停止播放 / 无曲目） */
  clear: () => void;
  /** 当前尝试是否已失败（供 playTrack 续写判断是否还要写入「正在播放」） */
  isFailed: () => boolean;
  /** 当前尝试是否已记录（供测试/诊断） */
  isRecorded: () => boolean;
}

export const createPlaybackHistoryGate = <TSong>(options: {
  /** 真正的写入副作用（useHistoryStore().recordPlay / useMusicJournalStore().recordPlay） */
  record: (song: TSong) => void;
}): PlaybackHistoryGate<TSong> => {
  let attempt:
    | (PlaybackHistoryAttempt<TSong> & {
        recorded: boolean;
        failed: boolean;
      })
    | null = null;

  // 只按当前曲目 id 匹配：切歌会由新的 begin 替换当前尝试；同曲目的音质/音效刷新
  // （refreshCurrentTrack 会递增 requestSeq 但不改变曲目）仍可正常记录一次。
  const matches = (currentTrackId: string | number | null | undefined): boolean => {
    if (!attempt || currentTrackId === null || currentTrackId === undefined) return false;
    return String(currentTrackId) === attempt.trackId;
  };

  return {
    begin(next) {
      attempt = {
        requestSeq: next.requestSeq,
        trackId: String(next.trackId),
        song: next.song,
        recorded: false,
        failed: false,
      };
    },
    markStarted(currentTrackId) {
      if (!attempt || !matches(currentTrackId)) return false;
      if (attempt.failed || attempt.recorded) return false;
      // 先置位再回调：record 内部若同步触发其它事件，也不会重复记录。
      attempt.recorded = true;
      options.record(attempt.song);
      return true;
    },
    markFailed(currentTrackId) {
      if (!attempt || !matches(currentTrackId)) return;
      attempt.failed = true;
    },
    clear() {
      attempt = null;
    },
    isFailed() {
      return Boolean(attempt?.failed);
    },
    isRecorded() {
      return Boolean(attempt?.recorded);
    },
  };
};
