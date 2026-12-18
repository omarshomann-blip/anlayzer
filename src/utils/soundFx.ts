export type ChessSoundType = 'move' | 'capture' | 'castle' | 'check' | 'end';

class WebAudioChessSounds {
  private ctx: AudioContext | null = null;
  private muted = false;

  public setMuted(muted: boolean): void {
    this.muted = muted;
  }

  public isMuted(): boolean {
    return this.muted;
  }

  private getContext(): AudioContext | null {
    if (this.muted || typeof window === 'undefined') return null;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return null;
    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
    return this.ctx;
  }

  private playTone(
    freq: number,
    endFreq: number,
    durationSec: number,
    type: OscillatorType,
    gainPeak: number,
    startOffsetSec = 0,
  ): void {
    const ctx = this.getContext();
    if (!ctx) return;

    const now = ctx.currentTime + startOffsetSec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();

    osc.type = type;
    osc.frequency.setValueAtTime(freq, now);
    if (endFreq !== freq) {
      osc.frequency.exponentialRampToValueAtTime(Math.max(20, endFreq), now + durationSec);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.linearRampToValueAtTime(gainPeak, now + 0.006);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + durationSec + 0.01);
  }

  public play(kind: ChessSoundType): void {
    if (this.muted) return;
    switch (kind) {
      case 'move':
        // Crisp wooden tap
        this.playTone(230, 110, 0.065, 'triangle', 0.16);
        break;
      case 'capture':
        // Punchier wooden snap
        this.playTone(320, 95, 0.09, 'sawtooth', 0.14);
        this.playTone(170, 80, 0.075, 'triangle', 0.18);
        break;
      case 'castle':
        // Double tap
        this.playTone(220, 115, 0.06, 'triangle', 0.14, 0);
        this.playTone(260, 130, 0.065, 'triangle', 0.14, 0.075);
        break;
      case 'check':
        // Alert chime
        this.playTone(540, 440, 0.14, 'sine', 0.16);
        this.playTone(810, 660, 0.12, 'triangle', 0.09, 0.02);
        break;
      case 'end':
        // Two-note resolution chord
        this.playTone(440, 440, 0.18, 'sine', 0.14, 0);
        this.playTone(554.37, 554.37, 0.28, 'sine', 0.14, 0.09);
        break;
    }
  }
}

export const chessSounds = new WebAudioChessSounds();
