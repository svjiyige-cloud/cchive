// Agent 帮找任务书（全局搜索 ⌘K 的兜底层）：用户按自然语言描述找会话，
// cchive 建一个新会话把任务书发出去；执行方用 rg 全盘扫 ~/.claude/projects
// 的 jsonl，结果以 cchive://session/<sid> 链接输出——ChatView 里点击直达
//（openExternal.ts 拦截 → App 注册的 handler 导入并打开）

export function buildAgentFindPrompt(q: string): string {
	return `【帮找会话】用户在 cchive 里找不到一个会话，你帮忙全盘找出来。

用户描述：${q}

搜索方法：
- 会话日志在 ~/.claude/projects/<munged>/<会话id>.jsonl，每行一个 JSON；user/assistant 行的 message.content 里有正文（text 段的 text 字段）。munged 规则：cwd 路径里的 / 和 . 都替换成 -（例：/Users/user/.p/projects/cchive → -Users-Apple--p-projects-cchive）。
- 用 rg 在 ~/.claude/projects/ 全量搜（不限当前项目目录，归档、未订阅的都要覆盖）；从描述里拆多组关键词分头试（中英文、同义词、提到的文件名/路径/报错原文）。
- 命中后按相关度挑 3-5 个候选；一个都没有就明确说没找到，并给出你搜过的关键词清单。

输出要求（markdown 列表，每项一行，别加代码块包裹）：
- [标题推断](cchive://session/<会话id>) —— 项目 <cwd>，匹配理由：一句摘录
标题推断取该会话首条用户消息或 ai-title 的概括。用户会点链接直接跳到会话，链接格式必须严格照上面写。
这是只读任务：不要修改任何文件。`;
}
