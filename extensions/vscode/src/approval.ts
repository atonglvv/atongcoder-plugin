// 审批决策的纯逻辑。
//
// 为什么单独一个文件：面板的交互（DOM）不好在无头环境里测，但"什么情况下可以放行、
// 什么情况下必须拒绝"是安全相关的判定，必须被测试钉住。所以把判定抽出来，
// UI 只负责收集点击与参数。

import type { PermissionDecision, PermissionRequest } from '@vibecoding/protocol'

/** 等真人做决定的上限。Core 侧 broker 是 5 分钟，这里留 1 分钟余量先自己收场 */
export const APPROVAL_UI_TIMEOUT_MS = 4 * 60_000

/** 面板回传的原始答复（来自 webview，等价于不可信输入） */
export interface ApprovalReply {
  requestId: string
  decision: 'approve' | 'approveTurn' | 'deny' | 'edit'
  args?: unknown
}

export function denyDecision(requestId: string, reason: string): PermissionDecision {
  return { requestId, decision: 'deny', reason }
}

/**
 * 「本轮同类都允许」能不能给？
 * 不可恢复的操作（destructive / Core 强制询问）永远只能逐次确认——
 * Core 侧 `ALWAYS_ASK` 也会再拦一次，这里是让用户在点之前就知道点了也没用。
 */
export function batchAllowed(req: PermissionRequest): boolean {
  return req.risk !== 'destructive' && !req.forceAskReason
}

/**
 * webview 答复 → PermissionDecision。
 * 任何结构不对的输入都**必须**落到 deny：审批通道是最后一道闸，宁可错拒。
 */
export function toDecision(reply: ApprovalReply): PermissionDecision {
  const { requestId } = reply
  switch (reply.decision) {
    case 'approve':
      return { requestId, decision: 'approve' }
    case 'approveTurn':
      return { requestId, decision: 'approveTurn' }
    case 'deny':
      return denyDecision(requestId, '用户在 VS Code 面板中拒绝')
    case 'edit': {
      const args = reply.args
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        return denyDecision(requestId, '改参数失败：参数必须是 JSON 对象')
      }
      return { requestId, decision: 'edit', args: args as Record<string, unknown> }
    }
    default:
      return denyDecision(requestId, '无法识别的审批结果')
  }
}