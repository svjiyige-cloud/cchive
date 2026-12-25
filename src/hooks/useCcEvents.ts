import {
	useEffect,
	type Dispatch,
	type RefObject,
	type SetStateAction,
} from "react";
import { nextUid } from "@/lib/utils";
import { call, sub } from "@/lib/ipc";
import { chime } from "@/lib/chime";
import { tCurrent } from "@/i18n";
import type {
	ActiveView,
	Block,
	CcEvent,
	ChatMessage,
	PermReq,
	QueueItem,
} from "@/lib/types";

interface Opts {
	refreshAll: () => void;
	viewKeyRef: RefObject<string | null>;
	queueRef: RefObject<Record<string, QueueItem[]>>;
	/** result 事件到达后要执行的动作（编辑重发续跑 / 排队「立即」插队）；
	 * key 不匹配（等待期切走会话）则丢弃——动作未产生副作用，安全 */
	afterResultRef: RefObject<{ key: string; run: () => void } | null>;
	/** 队列撤回（cancel_async_message）回执：cancelled=true 时 App 侧把原文
	 * 回填输入框继续编辑，false 提示已被处理（消息移屏在此 hook 内完成） */
	onQueueCancel: (uuid: string, cancelled: boolean) => void;
	/** /provider 命令反馈（名单回显/切换完成）：toast 呈现 */
	onProviderNotice: (msg: string) => void;
	setView: Dispatch<SetStateAction<ActiveView | null>>;
	setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
	setGenerating: Dispatch<SetStateAction<boolean>>;
	setPerms: Dispatch<SetStateAction<PermReq[]>>;
	setQueue: Dispatch<SetStateAction<Record<string, QueueItem[]>>>;
}

/** assistant 轮 usage 合计（与 Rust usage_sum 同口径：input+output+cache 读/建） */
function usageSum(u: Record<string, unknown> | null | undefined): number | null {
	if (!u) return null;
	let sum = 0;
	let any = false;
	for (const k of [
		"input_tokens",
		"output_tokens",
		"cache_creation_input_tokens",
		"cache_read_input_tokens",
	]) {
		const n = (u as Record<string, number>)[k];
		if (typeof n === "number" && Number.isFinite(n)) {
			sum += n;
			any = true;
		}
	}
	return any ? sum : null;
}

/** cc 进程事件流（blocks 已由 Rust 侧转换好），只做 UI 状态归位 */
export function useCcEvents(o: Opts) {
	useEffect(() => {
		const un = sub<CcEvent>("cc://evt", (ev) => {
			// 外部注入（mcp send_message）在 key 过滤前旁路：非当前视图至少刷侧栏
			// 排序/时间，让用户感知「这个会话来消息了」（当前视图走下方乐观回显）
			if (ev.kind === "inject" && ev.key !== o.viewKeyRef.current) {
				o.refreshAll();
				return;
			}
			// 会话级动作（按 ev.key 定位，与当前视图无关）：排队自动发送若挂在
			// 视图过滤之后，排队期间切走会话 → result 被丢弃 → 消息永远不自动发，
			// 进程 idle 退出后队列更被清空——「排队很久都不发」即此
			if (ev.kind === "result") {
				const isView = ev.key === o.viewKeyRef.current;
				if (isView) {
					o.setGenerating(false);
					setTimeout(o.refreshAll, 300);
				}
				// 挂起的「result 后动作」优先（编辑重发续跑）；否则本会话待发队列
				// 合并补发（「--」行分隔拼成一条）。生成中的新消息已不走队列（send
				// 直接写 stdin，cc 工具间隙 steering 消费），队列里只有遗留（注入
				// 失败暂存/进程退出前未发出），result 边界兜底补发
				const act = o.afterResultRef.current;
				if (act && act.key === ev.key) {
					o.afterResultRef.current = null;
					act.run();
				} else {
					const bucket = o.queueRef.current[ev.key] ?? [];
					if (bucket.length) {
						o.setQueue((q) => ({ ...q, [ev.key]: [] }));
						// 合并口径与 App.sendQueued 一致：文字「--」拼接（空段跳过）、图片汇总随行
						const text = bucket
							.map((it) => it.text)
							.filter((x) => x.trim())
							.join("\n--\n");
						const images = bucket.flatMap((it) => it.images ?? []);
						if (!text && !images.length) return; // 全空桶（异常数据）：清掉即止，不触发发送
						call("send_message", { key: ev.key, text, images: images.length ? images : undefined }).catch((err) => {
							// 发送失败（进程已亡等）：整队消息回队首防丢，留给用户处理
							console.warn("[queue] auto-send failed:", err);
							o.setQueue((q) => ({ ...q, [ev.key]: [...bucket, ...(q[ev.key] ?? [])] }));
							if (ev.key === o.viewKeyRef.current) o.setGenerating(false);
						});
						// 非当前视图不动全局 generating：切回后由 jsonl_written 跟随补显
						if (isView) o.setGenerating(true);
					}
				}
				return;
			}
			if (ev.kind === "exit") {
				// 进程结束不清排队：消息留着（localStorage 持久化），下次该会话直发
				// 新消息时自动合并发出——exit 即清会让未发送的补充无声丢失；
				// 挂起的 result 后动作一并作废（插队没有超时自清，进程死了会永久
				// 占用 afterResultRef，堵死后续编辑/插队）
				const act = o.afterResultRef.current;
				if (act && act.key === ev.key) o.afterResultRef.current = null;
				if (ev.key !== o.viewKeyRef.current) return; // 视图内 UI 归位在下方
			}
			if (ev.key !== o.viewKeyRef.current) return;
			const blocks: Block[] = ev.data?.blocks ?? [];
			// /provider 反馈（当前视图过滤之外没有意义——命令是人在界面上打的）
			if (ev.kind === "provider_info") {
				const d = ev.data ?? {};
				const cur =
					d.current === "default" || !d.current
						? tCurrent("lib.defaultProvider")
						: d.current;
				o.onProviderNotice(
					tCurrent("lib.providerInfo", { cur, list: (d.available ?? []).join("、") }),
				);
				o.setGenerating(false);
				return;
			}
			if (ev.kind === "provider_switched") {
				const p = ev.data?.provider;
				o.onProviderNotice(
					tCurrent("lib.providerSwitched", {
						p: p === "default" ? tCurrent("lib.defaultProvider") : p,
					}),
				);
				o.setGenerating(false);
				return;
			}
			switch (ev.kind) {
				case "init": {
					const sid = ev.data?.session_id ?? null;
					// view.key 同步切到 session_id：Rust 侧 init 时把进程从 uuid 键
					// re-key 为 session_id，此后事件/状态/send 全部同键（否则
					// mcp create_session 拉起的会话在侧栏打开后事件全部错键丢弃）
					if (sid) o.setView((v) => (v ? { ...v, key: sid, sessionId: sid } : v));
					break;
				}
				case "assistant":
					// 帧到达＝turn 存活证明（与 Rust 清 turn_done_at 锚同一不变量）：
					// 外部发起的 turn（路由派发/agent 注入）inject 事件键是派发方
					// uuid 键（init re-key 前）对不上视图，靠帧置位——assistant 帧
					// 只在生成中出现（--replay-user-messages 只回放 user）
					o.setGenerating(true);
					if (blocks.length) {
						// uuid 用 payload 的 jsonl 行 uuid（无则兜底生成）：fullReload
						// 已铺过/事件重发的同一行按 uuid 挡掉，不再重复追加
						const au = (ev.data?.uuid as string) || nextUid();
						o.setMessages((m) => {
							if (m.some((x) => x.uuid === au)) return m;
							return [
								...m,
								{
									uuid: au,
									role: "assistant",
									ts: null,
									blocks,
									// usage 合计（payload 是完整 jsonl 行，message.usage 在内）
									tokens: usageSum(ev.data?.message?.usage),
									// 生成模型（同上，message.model 在 payload 里）——品牌徽标用
									model: (ev.data?.message?.model as string) ?? null,
								},
							];
						});
					}
					break;
				case "inject": {
					// 外部注入消息（mcp send_message）：立即乐观上屏（local 待确认），
					// 流回显（--replay-user-messages）到达后走 user 分支统一就地转正。
					// uuid 用注入方带的（cc 队列标识，撤回凭它）；不带退本地生成
					const text = ev.data?.text;
					if (typeof text !== "string" || !text) break;
					o.setMessages((m) => [
						...m,
						{
							uuid: (ev.data?.uuid as string) || nextUid(),
							role: "user",
							ts: null,
							blocks: [{ type: "text", text }],
							local: true,
						},
					]);
					o.setGenerating(true);
					break;
				}
				case "queue_lifecycle": {
					// 插话队列生命周期（command_lifecycle 转发）：started＝消费开始，
					// 撤回窗口关闭——就地转正该条（清 queued 徽标/召回入口）。模型
					// 空闲时插话毫秒级即消费，靠它实时收口，不让「已插入队列」
					// 徽标误导到 turn 结束；uuid 找不到（外部注入等）即 no-op
					const uid = ev.data?.uuid as string | undefined;
					if (uid && ev.data?.state === "started") {
						o.setMessages((m) =>
							m.some((x) => x.uuid === uid && x.queued)
								? m.map((x) => (x.uuid === uid ? { ...x, queued: undefined } : x))
								: m,
						);
					}
					break;
				}
				case "queue_cancel": {
					// cancel_async_message 回执：撤回成功移除屏上条目（原文回填输入
					// 框在 onQueueCancel）；false＝已出队消费/不在队列，条目保留，
					// 但 queued 徽标顺手收掉（lifecycle/回显都漏掉的竞态兜底——
					// 已消费的消息不该再挂「已插入队列」可撤态）
					const uid = ev.data?.uuid as string | undefined;
					const cancelled = ev.data?.cancelled === true;
					if (!uid) break;
					if (cancelled) {
						o.setMessages((m) => m.filter((x) => x.uuid !== uid));
					} else {
						o.setMessages((m) =>
							m.some((x) => x.uuid === uid && x.queued)
								? m.map((x) => (x.uuid === uid ? { ...x, queued: undefined } : x))
								: m,
						);
					}
					o.onQueueCancel(uid, cancelled);
					break;
				}
				case "user": {
					// 同 assistant：能到这里的 user 帧都过了 Rust 的
					// sidechain/meta/companion 过滤（含 tool_result 回写），一律
					// turn 进行中——置位让派发会话生成中即显停止按钮
					o.setGenerating(true);
					const isToolResult =
						blocks.length > 0 && blocks.every((b) => b.type === "tool_result");
					if (isToolResult) {
						// 工具结果并回最近一条 assistant（谁调的工具谁看结果）。不能
						// 只看消息尾部：生成中插话被 cc 消费后，user 回显行落在消息
						// 尾部，之后本 turn 的 tool_result 到达时末尾是 user 行——走兜
						// 底会把工具输出渲染成「你」块，直到 turn 结束 jsonl 全量重读
						// 才恢复正确归属。从尾往前找最近的 assistant 并回（与 jsonl
						// 重读口径一致）；找不到任何 assistant 才保留 user 兜底。目标
						// 消息按索引复制替换（不可变更新）
						o.setMessages((m) => {
							for (let i = m.length - 1; i >= 0; i--) {
								if (m[i].role !== "assistant") continue;
								return [
									...m.slice(0, i),
									{ ...m[i], blocks: [...m[i].blocks, ...blocks] },
									...m.slice(i + 1),
								];
							}
							return [...m, { uuid: nextUid(), role: "user", ts: null, blocks }];
						});
						break;
					}
					// 流回显确认：就地转正最早的文本匹配乐观条目（local→已确认；
					// queued 条目转正同时清徽标——回显＝已被消费，与 read_session
					// 的 attachment 口径（已消费不挂徽标）、queue_lifecycle started
					// 三方同构）。cc 2.1.302 起 stdin 直插在工具间隙被消费时同样
					// 回显 user 事件（2026-10-18 实测），只认 local 漏掉 queued
					// 会把回显当新消息追加——同一条消息渲染两遍
					const echoed = blocks
						.filter((b) => b.type === "text")
						.map((b) => b.text ?? "")
						.join("\n");
					// 图片伴随行（MCP 图片的 "[Image: original ...]" 占位回放，
					// --replay-user-messages 帧剥掉 isMeta 字段时流层漏网）：
					// 不是用户输入，直接忽略，绝不渲染成「你」（与 jsonl 侧
					// read_session 的 isMeta/turnCompanion 过滤同口径）
					if (echoed.trimStart().startsWith("[Image: original")) break;
					// skill 注入行（"Base directory for this skill:" 开头，流帧
					// 只带 isSynthetic）同口径：不是用户输入（2026-10-30 会话
					// ad9e5f0f 实证 cn-relay 注入冒充「你」，Rust 流层双口径外
					// 前端再兜一道）
					if (echoed.trimStart().startsWith("Base directory for this skill:")) break;
					if (echoed) {
						o.setMessages((m) => {
							let done = false;
							const confirmed = m.map((x) => {
								if (
									!done &&
									(x.local || x.queued) &&
									x.blocks.some((b) => b.type === "text" && echoed.includes(b.text ?? "\0"))
								) {
									done = true;
									// queued 条目转正同时清徽标：回显到达＝已被消费，撤回
									// 窗口已关（与 queue_lifecycle started 同口径，双信号
									// 谁先到都收口）
									return x.queued ? { ...x, queued: undefined } : { ...x, local: false };
								}
								return x;
							});
							if (done) return confirmed;
							// 非用户输入的回显（task-notification 等）没有乐观态可
							// 转正：屏上已有同文本条目（jsonl 全量先铺过/事件重发）
							// 即视为重复，不追加
							if (
								m.some(
									(x) =>
										x.role === "user" &&
										x.blocks.some((b) => b.type === "text" && (b.text ?? "") === echoed),
								)
							)
								return m;
							return [
								...m,
								{
									uuid: (ev.data?.uuid as string) || nextUid(),
									role: "user",
									ts: null,
									blocks,
								},
							];
						});
						break;
					}
					if (blocks.some((b) => b.type === "image")) {
						// 纯图回显（无 text 块，echoed 为空走不到上面）：local/queued
						// 纯图乐观条目按图片数量转正（无文本可匹配）；无乐观态时屏上
						// 已有同构条目视为重复不追加——与上面 echoed 的转正/去重同构
						const imgN = blocks.filter((b) => b.type === "image").length;
						o.setMessages((m) => {
							let done = false;
							const confirmed = m.map((x) => {
								if (done || !(x.local || x.queued)) return x;
								if (
									!x.blocks.some((b) => b.type === "text") &&
									x.blocks.filter((b) => b.type === "image").length === imgN
								) {
									done = true;
									return x.queued ? { ...x, queued: undefined } : { ...x, local: false };
								}
								return x;
							});
							if (done) return confirmed;
							if (
								m.some(
									(x) =>
										x.role === "user" &&
										!x.blocks.some((b) => b.type === "text") &&
										x.blocks.filter((b) => b.type === "image").length === imgN,
								)
							)
								return m;
							return [
								...m,
								{
									uuid: (ev.data?.uuid as string) || nextUid(),
									role: "user",
									ts: null,
									blocks,
								},
							];
						});
						break;
					}
					if (blocks.length)
						o.setMessages((m) => [
							...m,
							{
								uuid: (ev.data?.uuid as string) || nextUid(),
								role: "user",
								ts: null,
								blocks,
							},
						]);
					break;
				}
				case "ask": {
					chime(); // 等用户确认的横幅出现：声音提醒（可能切走了会话窗口视线）
					const d = ev.data ?? {};
					if (d.id)
						o.setPerms((p) => [
							...p,
							{
								id: d.id,
								kind: "ask" as const,
								tool_name: d.tool_name,
								questions: d.input?.questions ?? [],
								input: d.input,
							},
						]);
					break;
				}
				case "permission": {
					chime();
					const d = ev.data ?? {};
					if (d.tool_name)
						o.setPerms((p) => [
							...p,
							{ id: d.id, tool_name: d.tool_name, input: d.input },
						]);
					break;
				}
				case "permission_cleared":
					o.setPerms((p) => p.filter((x) => x.id !== ev.data?.requestId));
					break;
				case "exit":
					o.setGenerating(false);
					o.setPerms([]);
					// 队列清理与 afterResult 作废已在上方（视图过滤前）处理
					if (ev.data?.reason === "idle-timeout") {
						o.setMessages((m) => [
							...m,
							{
								uuid: nextUid(),
								role: "assistant",
								ts: null,
								blocks: [
									{
										type: "text",
										text: tCurrent("lib.sleepNote"),
									},
								],
							},
						]);
					}
					break;
				case "stderr":
					console.warn("[cc stderr]", ev.data?.line);
					break;
				default:
					break;
			}
		});
		return () => {
			un.then((f) => f());
		};
		// setters/refs 均稳定，真正会变的是 refreshAll
	}, [o.refreshAll]);
}
