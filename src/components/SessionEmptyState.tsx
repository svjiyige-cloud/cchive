import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
} from "@/components/ui/empty";
import { useT } from "@/i18n";

/** 空会话占位（蜂巢气泡插图）：自 ChatView 抽出，纯展示 */
export default function SessionEmptyState() {
	const { t } = useT();
	return (
		<Empty className="flex-1">
			<EmptyHeader>
				<EmptyMedia>
					{/* 蜂巢气泡插图：蜂格中悬着等待输入的气泡，三点轻弹呼应生成中的 cc-dot */}
					<svg viewBox="0 0 160 132" className="w-40" aria-hidden="true">
						{/* 背景装饰：小蜂格与散点 */}
						<polygon
							points="41,24 35,35 21,35 15,24 21,13 35,13"
							className="fill-none stroke-amber-500/30 dark:stroke-amber-400/25"
							strokeWidth="1.5"
						/>
						<polygon
							points="144,102 139,111 129,111 124,102 129,93 139,93"
							className="fill-none stroke-amber-500/30 dark:stroke-amber-400/25"
							strokeWidth="1.5"
						/>
						<circle cx="136" cy="38" r="3" className="fill-amber-500/30 dark:fill-amber-400/25" />
						<circle cx="20" cy="82" r="2.5" className="fill-amber-500/30 dark:fill-amber-400/25" />
						<circle cx="118" cy="14" r="2" className="fill-amber-500/30 dark:fill-amber-400/25" />
						{/* 主蜂格 */}
						<polygon
							points="126,64 103,104 57,104 34,64 57,24 103,24"
							className="fill-amber-500/10 stroke-amber-500/40 dark:fill-amber-400/[0.07] dark:stroke-amber-400/30"
							strokeWidth="2"
						/>
						{/* 悬在蜂格中的聊天气泡 */}
						<path
							d="M 63 78 L 55 92 L 76 80 Z"
							className="fill-background stroke-amber-500/60 dark:stroke-amber-400/50"
							strokeWidth="1.5"
							strokeLinejoin="round"
						/>
						<rect
							x="53"
							y="48"
							width="54"
							height="32"
							rx="10"
							className="fill-background stroke-amber-500/60 dark:stroke-amber-400/50"
							strokeWidth="1.5"
						/>
						<g className="fill-amber-500 dark:fill-amber-400">
							<circle className="cc-dot" cx="68" cy="64" r="3.5" />
							<circle className="cc-dot" cx="80" cy="64" r="3.5" />
							<circle className="cc-dot" cx="92" cy="64" r="3.5" />
						</g>
					</svg>
				</EmptyMedia>
				<EmptyDescription className="text-[13px]">
					{t("status.emptySession")}
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}
