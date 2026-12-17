export interface VowelWeights {
  aa: number;
  ih: number;
  ou: number;
  ee: number;
  oh: number;
}

const ZERO_VOWELS: VowelWeights = { aa: 0, ih: 0, ou: 0, ee: 0, oh: 0 };

/**
 * Smooth mouth lip-sync driver supporting both scalar RMS amplitude (immediate
 * compatibility with Web Audio AnalyserNode) and 5-vowel weights.
 */
export class LipSyncDriver {
  private targetLevel = 0;
  private currentLevel = 0;
  private targetVowels: VowelWeights = { ...ZERO_VOWELS };
  private currentVowels: VowelWeights = { ...ZERO_VOWELS };
  private vowelMode = false;

  setLevel(level: number): void {
    this.vowelMode = false;
    this.targetLevel = Math.max(0, Math.min(1, Number.isFinite(level) ? level : 0));
  }

  setVowels(weights: Partial<VowelWeights>): void {
    this.vowelMode = true;
    this.targetVowels = {
      aa: clamp01(weights.aa ?? 0),
      ih: clamp01(weights.ih ?? 0),
      ou: clamp01(weights.ou ?? 0),
      ee: clamp01(weights.ee ?? 0),
      oh: clamp01(weights.oh ?? 0),
    };
    this.targetLevel = Math.max(
      this.targetVowels.aa,
      this.targetVowels.oh * 0.9,
      this.targetVowels.ee * 0.65,
      this.targetVowels.ih * 0.45,
      this.targetVowels.ou * 0.6,
    );
  }

  reset(): void {
    this.targetLevel = 0;
    this.currentLevel = 0;
    this.targetVowels = { ...ZERO_VOWELS };
    this.currentVowels = { ...ZERO_VOWELS };
    this.vowelMode = false;
  }

  step(dt: number): {
    mouthOpen: number;
    mouthForm: number;
    vowels: VowelWeights;
  } {
    const safeDt = Math.min(Math.max(dt, 0), 0.05);
    const attack = 1 - Math.exp(-safeDt * 24);
    const release = 1 - Math.exp(-safeDt * 14);

    if (this.vowelMode) {
      for (const key of ["aa", "ih", "ou", "ee", "oh"] as const) {
        const target = this.targetVowels[key];
        const cur = this.currentVowels[key];
        const alpha = target > cur ? attack : release;
        this.currentVowels[key] = cur + (target - cur) * alpha;
      }
      const open = Math.min(
        1,
        this.currentVowels.aa * 1.0 +
          this.currentVowels.oh * 0.8 +
          this.currentVowels.ee * 0.55 +
          this.currentVowels.ih * 0.35 +
          this.currentVowels.ou * 0.5,
      );
      const form = Math.max(
        -1,
        Math.min(
          1,
          (this.currentVowels.ih + this.currentVowels.ee) * 0.7 -
            (this.currentVowels.ou + this.currentVowels.oh) * 0.65,
        ),
      );
      this.currentLevel = open;
      return { mouthOpen: open, mouthForm: form, vowels: { ...this.currentVowels } };
    }

    const alpha = this.targetLevel > this.currentLevel ? attack : release;
    this.currentLevel += (this.targetLevel - this.currentLevel) * alpha;
    // Synthesize a natural speech openness curve from scalar RMS
    const open = this.currentLevel < 0.02 ? 0 : this.currentLevel;
    this.currentVowels = {
      aa: open,
      ih: open * 0.2,
      ou: open * 0.15,
      ee: open * 0.25,
      oh: open * 0.35,
    };
    return {
      mouthOpen: open,
      mouthForm: open * 0.1,
      vowels: { ...this.currentVowels },
    };
  }
}

function clamp01(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}
