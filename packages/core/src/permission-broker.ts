// 审批通道（Core → 壳 → 人）。
//
// 权限引擎只负责算「该不该问」，真正问到人得靠这条反向调用。三条硬约束：
//   ① 壳返回的东西**必须是合法的 PermissionDecision**，且 requestId 对得上；
//      对不上就拒绝——不能把"另一个请求的同意"错当成本次同意
//   ② 任何异常（超时、壳崩、参数不合法）都**拒绝**，绝不因为"没问到"就放行
//   ③ 超时要够长：这是等一个真人看代码，不是等网络。但也不能无限等，否则
//      Agent 会永远挂着，用户以为卡死了

import {
  Methods,
  PermissionDecision,
  type PermissionRequest,
} from '@vibecoding/protocol'

import type { ToolApprover } from './tools.js'
import type { Peer } from './rpc.js'

/** 等真人审批的时间上限。超过就当作"没批"，拒绝执行。 */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000

export class PermissionBroker implements ToolApprover {
  constructor(
    private readonly peer: Peer,
    private readonly timeoutMs: number = APPROVAL_TIMEOUT_MS,
  ) {}

  async approve(request: PermissionRequest): Promise<PermissionDecision> {
    const deny = (reason: string): PermissionDecision => ({
      requestId: request.requestId,
      decision: 'deny',
      reason,
    })

    let raw: unknown
    try {
      raw = await this.peer.call(Methods.requestPermission, request, { timeoutMs: this.timeoutMs })
    } catch (err) {
      // 超时 / 对端关闭 / 壳抛错：一律拒绝，理由要能让人看懂发生了什么
      const msg = err instanceof Error ? err.message : String(err)
      return deny(`审批通道不可用，已拒绝执行：${msg}`)
    }

    const parsed = PermissionDecision.safeParse(raw)
    if (!parsed.success) {
      return deny('壳返回的审批结果不合法，已拒绝执行')
    }
    if (parsed.data.requestId !== request.requestId) {
      // 这条尤其重要：把别人的同意当成本次同意，等于没有审批
      return deny(
        `审批结果与请求不匹配（期望 ${request.requestId}，收到 ${parsed.data.requestId}），已拒绝执行`,
      )
    }
    return parsed.data
  }
}
