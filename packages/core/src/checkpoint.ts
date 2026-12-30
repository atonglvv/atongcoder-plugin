// 一回合内的回滚点（checkpoint）编排。
//
// 规则很简单，但每一条都是"别毁用户代码"换来的：
//   ① 只在**真要写文件**之前建快照：只读的一轮不该在工作区里留任何痕迹；
//   ② 一轮只建一份：同轮第二次写入不该把"已经改过的"当成"动手之前"；
//   ③ 建不出来就别写：宁可这一刀不落，也不能留下一个回不去的改动；
//   ④ 一轮结束补拍"写完之后"的状态（settle），否则回滚时无法区分
//      "Agent 改的"和"用户后来手改的"，只能一律当冲突。
//
// Core 自己不碰文件系统：真正的快照由壳（影子 git 仓库）执行，这里只做时序与决策。

import type { CheckpointInfo } from '@vibecoding/protocol'

/** 壳侧能力面的最小子集（便于单测注入假实现） */
export interface CheckpointBackend {
  checkpointCreate(input: { turnId: string; label: string }): Promise<CheckpointInfo>
  checkpointSettle(checkpointId: string): Promise<void>
}

export class CheckpointError extends Error {}

export class TurnCheckpoint {
  private info: CheckpointInfo | undefined
  private creating: Promise<CheckpointInfo> | undefined

  constructor(
    private readonly backend: CheckpointBackend,
    private readonly turnId: string,
    /** 壳是否声明实现了 checkpoint（JetBrains 目前没有 ⇒ 不建，也不假装有） */
    private readonly supported: boolean,
    private readonly onCreated: (info: CheckpointInfo) => void,
  ) {}

  /** 本轮是否已经建过快照 */
  get created(): CheckpointInfo | undefined {
    return this.info
  }

  /**
   * 写文件之前调用。第一次调用建快照，之后复用。
   * 建不出来就抛错——调用方必须因此中止这次写入。
   */
  async beforeWrite(): Promise<CheckpointInfo | undefined> {
    if (!this.supported) return undefined
    if (this.info) return this.info
    if (!this.creating) {
      // 标记位先立起来，避免并发写入各建一份
      this.creating = this.backend
        .checkpointCreate({ turnId: this.turnId, label: `turn ${this.turnId}` })
        .then((info) => {
          this.info = info
          this.onCreated(info)
          return info
        })
        .catch((err: unknown) => {
          this.creating = undefined
          throw new CheckpointError(
            `无法建立回滚点（${err instanceof Error ? err.message : String(err)}），已阻止本轮写入`,
          )
        })
    }
    return await this.creating
  }

  /**
   * 本轮结束（无论正常结束还是被取消）补拍"写完之后"的状态。
   * 失败不抛：文件已经写下去了，回滚点缺一份"之后"只是让回滚变保守（全当冲突），
   * 不该反过来把已经成功的写入报成失败。
   */
  async settle(): Promise<string | undefined> {
    if (!this.info) return undefined
    try {
      await this.backend.checkpointSettle(this.info.id)
      return undefined
    } catch (err) {
      return err instanceof Error ? err.message : String(err)
    }
  }
}