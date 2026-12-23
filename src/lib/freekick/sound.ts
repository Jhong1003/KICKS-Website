// Small synthesized impacts. Only create audio after an explicit user gesture.
let audio: AudioContext | undefined;
export async function enableSound() {
	audio ??= new AudioContext();
	await audio.resume();
	return audio.state === "running";
}

export function impact(kind: string, power: number) {
	if (!audio || audio.state !== "running") return;
	const ctx = audio;
	const start = ctx.currentTime;
	function tone(hz: number, end: number, duration: number, volume: number) {
		const osc = ctx.createOscillator(), gain = ctx.createGain();
		osc.frequency.setValueAtTime(hz, start);
		osc.frequency.exponentialRampToValueAtTime(end, start + duration);
		gain.gain.setValueAtTime(0, start);
		gain.gain.linearRampToValueAtTime(volume, start + 0.003);
		gain.gain.exponentialRampToValueAtTime(0.0001, start + duration);
		osc.connect(gain).connect(ctx.destination);
		osc.start(start); osc.stop(start + duration);
	}
	if (kind === "post") {
		tone(730, 720, 0.37, 0.031);
		tone(1170, 1165, 0.24, 0.014);
	} else if (kind === "kick") tone(182, 64, 0.145, 0.045 + power * 0.04);
	else if (kind === "save" || kind === "wall") tone(118, 58, 0.105, 0.045);
	else if (kind !== "goal") return;
	const net = kind === "goal";
	const samples = ctx.createBuffer(1, Math.round(ctx.sampleRate * (net ? 0.29 : 0.055)), ctx.sampleRate);
	const channel = samples.getChannelData(0);
	for (let i = 0; i < channel.length; i++) {
		const t = i / channel.length;
		channel[i] = (Math.random() * 2 - 1) * (1 - t) ** 3 * (net ? 0.038 : 0.06);
	}
	const noise = ctx.createBufferSource(), filter = ctx.createBiquadFilter();
	filter.type = "lowpass"; filter.frequency.value = net ? 2450 : 1380;
	noise.buffer = samples; noise.connect(filter).connect(ctx.destination);
	noise.start(start + (net ? 0.05 : 0));
}
