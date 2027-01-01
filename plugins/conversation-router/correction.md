## requireDispatch

本轮明确指定执行成员，尚未派发。使用 call_agent 交给指定成员，不要代做。缺少必要信息时返回 {"state":"needs_input","text":"要问用户的问题"}。

## nativeOnly

只能通过原生 function calling 返回工具调用，正文禁止输出任何工具标记。尚未执行。

## correctChoice

尚未派发。只返回符合当前工具定义的参数。原话由系统保留，不填 message。仅能续用本次候选所属的同成员窗口，独立后续动作可用 new。

## plan

尚未派发。请用一次 plan_work 表达全部指定成员和依赖关系，条件审核步骤也要列入 after 依赖。required 是指定成员。每一步必须指定 sessionMode。上下游不同人只用 after 交接成果，不能续聊其他成员的窗口。只有继续该成员本人的同一任务才填 continueTask，独立工作用 new 并省略 continueTask。

## independent

按 newSessions 数量分别发出原生 call_agent 调用。每项独立使用 sessionMode=new、不同的简短 title 和具体 prompt。不要把多个会话合并为一条要求成员自行拆分的指令。不要填写 message 或 continueTask。尚未执行任何操作。

## retry

上次规划格式或参数不符合当前可用工具，尚未执行。严格按当前定义重新规划，禁止猜测任务 ID。回忆事实缺少证据时先用 read_chat 查询；无法判断就询问用户，不要承诺派发。
