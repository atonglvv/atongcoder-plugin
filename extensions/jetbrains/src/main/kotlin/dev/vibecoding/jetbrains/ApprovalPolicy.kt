package dev.vibecoding.jetbrains

/**
 * 审批策略的纯逻辑：谁该问、谁不该问、用户的选择翻译成什么决定。
 *
 * 单独拎出来的原因很实际：**"什么时候可以不问用户"是安全边界**，
 * 写在 UI 回调里就没法断言了。这里不依赖 IDE API，`tools/WritePlanCheck.kt` 直接跑。
 */
/** 用户在审批弹窗里做出的选择；映射成协议 `PermissionDecision` 的活由 [CoreConnection] 干 */
sealed class ApprovalChoice {
    object ApproveOne : ApprovalChoice()
    object ApproveTurn : ApprovalChoice()
    data class Edit(val argsJson: String) : ApprovalChoice()
    data class Deny(val reason: String) : ApprovalChoice()
}

object ApprovalPolicy {
    /**
     * 是否可以不问用户直接放行。
     *
     * 只有一种情况：`read` 且没有被强制询问的理由（如命中用户黑名单规则）。
     * `destructive` 永远返回 false——Core 侧的 `ALWAYS_ASK` 是第二道锁，
     * 壳这边不能自己开一条旁路。
     */
    fun autoApprove(risk: String, forceAskReason: String?): Boolean =
        risk == "read" && forceAskReason.isNullOrBlank()

    /** 是否提供"本轮同类都允许"：不可恢复或强制询问的操作必须逐个看 */
    fun offersApproveTurn(risk: String, forceAskReason: String?): Boolean =
        risk != "destructive" && forceAskReason.isNullOrBlank()

    /** 审批弹窗标题里那句摘要：有 diff 就说改什么，没有就说调什么工具 */
    fun summary(tool: String, diffPath: String?, added: Int, removed: Int): String =
        if (diffPath != null) {
            "将修改 $diffPath（+$added −$removed）"
        } else {
            "将执行 $tool"
        }

    /**
     * 把用户的选择翻译成协议 `PermissionDecision` 的决策名。
     *
     * 这里只做"选择 → 决策"的映射，JSON 组装留在 `CoreConnection`：
     * 纯逻辑层不该知道 Jackson 的存在。
     */
    fun decisionName(choice: ApprovalChoice): String = when (choice) {
        is ApprovalChoice.ApproveOne -> "approve"
        is ApprovalChoice.ApproveTurn -> "approveTurn"
        is ApprovalChoice.Edit -> "edit"
        is ApprovalChoice.Deny -> "deny"
    }
}