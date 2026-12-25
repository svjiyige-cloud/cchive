/**
 * 确认横幅（权限请求／AskUserQuestion）出现时的提示音：WebAudio 合成上行双音，
 * 无资源文件可分发。AudioContext 惰性创建、失败静默——无音频设备或未解锁时
 * 不影响横幅本身的功能。
 */
let ctx: AudioContext | null = null;

function playTones(ac: AudioContext, freqs: number[], step: number, peak: number) {
	const t0 = ac.currentTime + 0.01;
	for (const [i, freq] of freqs.entries()) {
		const osc = ac.createOscillator();
		const gain = ac.createGain();
		osc.type = "sine";
		osc.frequency.value = freq;
		const t = t0 + i * step;
		gain.gain.setValueAtTime(0.0001, t);
		gain.gain.exponentialRampToValueAtTime(peak, t + 0.02);
		gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.45);
		osc.connect(gain).connect(ac.destination);
		osc.start(t);
		osc.stop(t + 0.5);
	}
}

function ensureCtx(): AudioContext | null {
	try {
		ctx ??= new AudioContext();
		if (ctx.state === "suspended") void ctx.resume();
		return ctx;
	} catch {
		return null;
	}
}

export function chime() {
	const ac = ensureCtx();
	if (ac) playTones(ac, [659.25, 880], 0.14, 0.22); // E5 → A5 纯四度上行
}

/** 完成提醒音（watch 会话干完了）：E5-A5-C6 大调琶音三连上行——比确认音
 *  多一级更「收尾」的听感，与权限提示音区分开 */
export function chimeDone() {
	const ac = ensureCtx();
	if (ac) playTones(ac, [659.25, 880, 1046.5], 0.13, 0.22);
}
