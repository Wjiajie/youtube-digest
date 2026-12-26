import { LipSyncDriver, type VowelWeights } from "./lipsync.ts";
import {
  createDefaultParameters,
  type ExpressionId,
  type MotionId,
  type ParameterMap,
} from "./schema.ts";

export type VoicePhase =
  | "idle"
  | "connecting"
  | "listening"
  | "thinking"
  | "speaking"
  | "reconnecting";

interface ExpressionPreset {
  eyeSmile: number;
  eyeOpenScale: number;
  browY: number;
  browAngle: number;
  mouthForm: number;
  blush: number;
  headRoll: number;
  headPitch: number;
}

const EXPRESSION_PRESETS: Record<ExpressionId, ExpressionPreset> = {
  neutral: {
    eyeSmile: 0,
    eyeOpenScale: 1,
    browY: 0,
    browAngle: 0,
    mouthForm: 0.05,
    blush: 0,
    headRoll: 0,
    headPitch: 0,
  },
  happy: {
    eyeSmile: 0.85,
    eyeOpenScale: 0.92,
    browY: 0.35,
    browAngle: 0.15,
    mouthForm: 0.85,
    blush: 0.65,
    headRoll: 0.12,
    headPitch: 0.05,
  },
  relaxed: {
    eyeSmile: 0.35,
    eyeOpenScale: 0.84,
    browY: 0.1,
    browAngle: 0.05,
    mouthForm: 0.42,
    blush: 0.2,
    headRoll: 0.06,
    headPitch: -0.02,
  },
  sad: {
    eyeSmile: 0,
    eyeOpenScale: 0.78,
    browY: -0.35,
    browAngle: -0.55,
    mouthForm: -0.65,
    blush: 0,
    headRoll: -0.1,
    headPitch: -0.22,
  },
  surprised: {
    eyeSmile: 0,
    eyeOpenScale: 1.12,
    browY: 0.75,
    browAngle: 0.1,
    mouthForm: -0.2,
    blush: 0.15,
    headRoll: 0,
    headPitch: 0.14,
  },
  angry: {
    eyeSmile: 0,
    eyeOpenScale: 0.85,
    browY: -0.45,
    browAngle: 0.65,
    mouthForm: -0.55,
    blush: 0.3,
    headRoll: -0.05,
    headPitch: -0.12,
  },
};

export class PuppetAnimator {
  private elapsed = 0;
  private blinkTimer = 3.2;
  private blinkProgress = -1;
  private gazeX = 0;
  private gazeY = 0;
  private pointerX = 0;
  private pointerY = 0;
  private pointerActive = false;

  private activeExpression: ExpressionId = "neutral";
  private expressionIntensity = 0;
  private expressionRemaining = 0;
  private currentExpressionWeight = 0;

  private activeMotion: MotionId = "idle";
  private motionTime = 0;
  private turn = 0;

  private voicePhase: VoicePhase = "idle";
  private listeningLevel = 0;
  private speakingWeight = 0;
  private listeningWeight = 0;
  private thinkingWeight = 0;
  private prevLipOpen = 0;
  private speechAccent = 0;
  private speechEnergy = 0;
  private listenNodEnv = 0;

  private readonly lipSync = new LipSyncDriver();
  private params: ParameterMap = createDefaultParameters();

  setVoicePhase(phase: VoicePhase): void {
    this.voicePhase = phase;
  }

  setListeningLevel(level: number): void {
    this.listeningLevel = Number.isFinite(level)
      ? Math.max(0, Math.min(1, level))
      : 0;
  }

  setTurn(turn: number): void {
    this.turn = turn;
  }

  getTurn(): number {
    return this.turn;
  }

  setPointerTarget(nx: number, ny: number, active = true): void {
    this.pointerActive = active;
    this.pointerX = Math.max(-1, Math.min(1, nx));
    this.pointerY = Math.max(-1, Math.min(1, ny));
  }

  setExpression(
    id: ExpressionId,
    intensity = 0.6,
    duration = 4,
    ownerTurn?: number,
  ): boolean {
    if (ownerTurn !== undefined && ownerTurn !== this.turn) return false;
    this.activeExpression = id;
    this.expressionIntensity = id === "neutral" ? 0 : Math.max(0, Math.min(1, intensity));
    this.expressionRemaining = id === "neutral" ? 0 : Math.max(0.2, Math.min(15, duration));
    return true;
  }

  playMotion(id: MotionId, ownerTurn?: number): boolean {
    if (ownerTurn !== undefined && ownerTurn !== this.turn) return false;
    this.activeMotion = id;
    this.motionTime = 0;
    return true;
  }

  stopMotion(): void {
    this.activeMotion = "idle";
    this.motionTime = 0;
  }

  setLipLevel(level: number): void {
    this.lipSync.setLevel(level);
  }

  setLipVowels(weights: Partial<VowelWeights>): void {
    this.lipSync.setVowels(weights);
  }

  resetLip(): void {
    this.lipSync.reset();
  }

  reset(): void {
    this.activeExpression = "neutral";
    this.expressionIntensity = 0;
    this.expressionRemaining = 0;
    this.currentExpressionWeight = 0;
    this.activeMotion = "idle";
    this.motionTime = 0;
    this.voicePhase = "idle";
    this.listeningLevel = 0;
    this.speakingWeight = 0;
    this.listeningWeight = 0;
    this.thinkingWeight = 0;
    this.prevLipOpen = 0;
    this.speechAccent = 0;
    this.speechEnergy = 0;
    this.listenNodEnv = 0;
    this.lipSync.reset();
    this.params = createDefaultParameters();
  }

  step(rawDt: number, options?: { reducedMotion?: boolean }): ParameterMap {
    const dt = Math.min(Math.max(rawDt, 0), 0.05);
    this.elapsed += dt;
    this.motionTime += dt;

    const reduced = options?.reducedMotion === true;

    // 1. Expression decay & smooth blend
    if (this.expressionRemaining > 0) {
      this.expressionRemaining = Math.max(0, this.expressionRemaining - dt);
      if (this.expressionRemaining === 0) {
        this.expressionIntensity = 0;
      }
    }
    const targetExprWeight = this.expressionRemaining > 0 ? this.expressionIntensity : 0;
    this.currentExpressionWeight +=
      (targetExprWeight - this.currentExpressionWeight) * (1 - Math.exp(-dt * 8));
    const preset = EXPRESSION_PRESETS[this.activeExpression];
    const ew = this.currentExpressionWeight;

    // 2. Natural blink cycle
    let blinkFactor = 1;
    if (!reduced) {
      if (this.blinkProgress >= 0) {
        this.blinkProgress += dt / 0.16;
        if (this.blinkProgress >= 1) {
          this.blinkProgress = -1;
          // Deterministic pseudo-random interval between 2.8s and 5.2s
          this.blinkTimer = 2.8 + ((Math.sin(this.elapsed * 12.9898) * 43758.5453) % 1 + 1) % 1 * 2.4;
        } else {
          blinkFactor = Math.abs(this.blinkProgress * 2 - 1);
          blinkFactor = blinkFactor * blinkFactor;
        }
      } else {
        this.blinkTimer -= dt;
        if (this.blinkTimer <= 0) this.blinkProgress = 0;
      }
    }

    // 3. Idle breathing & subtle sway
    const breath = reduced ? 0 : (Math.sin(this.elapsed * 1.65) + 1) * 0.5;
    const idleSwayX = reduced ? 0 : Math.sin(this.elapsed * 0.72) * 0.14;
    const idleHeadYaw = reduced ? 0 : Math.sin(this.elapsed * 0.55) * 0.12;
    const idleHeadPitch = reduced ? 0 : Math.sin(this.elapsed * 0.85 + 0.6) * 0.06;
    const idleHeadRoll = reduced ? 0 : Math.sin(this.elapsed * 0.48 + 1.2) * 0.05;

    // 4. Gaze tracking (pointer or gentle ambient saccade)
    const phaseBlend = 1 - Math.exp(-dt * 6);
    const isThinking =
      this.voicePhase === "thinking" ||
      this.voicePhase === "connecting" ||
      this.voicePhase === "reconnecting";
    this.speakingWeight += ((this.voicePhase === "speaking" ? 1 : 0) - this.speakingWeight) * phaseBlend;
    this.listeningWeight += ((this.voicePhase === "listening" ? 1 : 0) - this.listeningWeight) * phaseBlend;
    this.thinkingWeight += ((isThinking ? 1 : 0) - this.thinkingWeight) * phaseBlend;

    const targetGazeX = this.pointerActive
      ? this.pointerX * 0.75
      : reduced
        ? 0
        : isThinking
          ? 0.24
          : Math.sin(this.elapsed * 0.43) * 0.2;
    const targetGazeY = this.pointerActive
      ? this.pointerY * 0.6
      : reduced
        ? 0
        : isThinking
          ? 0.18
          : Math.sin(this.elapsed * 0.31 + 1) * 0.12;
    const gazeLerp = 1 - Math.exp(-dt * 7);
    this.gazeX += (targetGazeX - this.gazeX) * gazeLerp;
    this.gazeY += (targetGazeY - this.gazeY) * gazeLerp;

    // 5. Procedural motion curves
    let armWaveR = 0;
    let armWaveL = 0;
    let nodOffset = 0;
    let thinkPose = 0;
    let motionHeadRoll = 0;
    let motionHeadYaw = 0;
    let motionSway = 0;

    if (!reduced) {
      if (this.activeMotion === "wave") {
        const dur = 2.4;
        if (this.motionTime >= dur) {
          this.activeMotion = "idle";
          this.motionTime = 0;
        } else {
          const p = this.motionTime / dur;
          const envelope = Math.sin(Math.min(1, p * 4) * (Math.PI / 2)) *
            Math.sin(Math.min(1, (1 - p) * 4) * (Math.PI / 2));
          armWaveR = envelope * (0.72 + Math.sin(this.motionTime * 9.5) * 0.28);
          motionHeadRoll = envelope * 0.24;
          motionSway = envelope * Math.sin(this.motionTime * 4.5) * 0.34;
        }
      } else if (this.activeMotion === "nod") {
        const dur = 1.2;
        if (this.motionTime >= dur) {
          this.activeMotion = "idle";
          this.motionTime = 0;
        } else {
          const p = this.motionTime / dur;
          nodOffset = Math.sin(p * Math.PI * 2) * Math.sin(p * Math.PI) * 0.68;
        }
      } else if (this.activeMotion === "think") {
        const dur = 3.2;
        if (this.motionTime >= dur) {
          this.activeMotion = "idle";
          this.motionTime = 0;
        } else {
          const p = this.motionTime / dur;
          const env = Math.sin(p * Math.PI);
          thinkPose = env;
          motionHeadRoll = env * -0.32;
          motionHeadYaw = env * 0.28;
          armWaveL = env * 0.35;
        }
      } else if (this.activeMotion === "stand") {
        // Alert upright stance: damp idle sway
        motionSway = -idleSwayX * 0.7;
      }
    }

    // 6. LipSync & speech-reactive choreography
    const lip = this.lipSync.step(dt);
    const lipDelta = lip.mouthOpen - this.prevLipOpen;
    this.prevLipOpen = lip.mouthOpen;
    if (lipDelta > 0.06) {
      this.speechAccent = Math.min(1, this.speechAccent + lipDelta * 2.1);
    }
    this.speechAccent *= Math.exp(-dt * 5.5);
    this.speechEnergy += (lip.mouthOpen - this.speechEnergy) * (1 - Math.exp(-dt * 8));

    if (this.listeningLevel > 0.28 && this.listeningWeight > 0.3) {
      this.listenNodEnv = Math.min(1, this.listenNodEnv + dt * 4.5);
    } else {
      this.listenNodEnv *= Math.exp(-dt * 3.5);
    }

    let speechYaw = 0;
    let speechRoll = 0;
    let speechPitch = 0;
    let speechSway = 0;
    let speechBrow = 0;
    let speechEyeSmile = 0;
    let speechSmileForm = 0;
    let syllableForm = 0;
    let thinkRoll = 0;
    let thinkYaw = 0;
    let thinkPitch = 0;
    let thinkBrowL = 0;
    let thinkBrowR = 0;
    let listenRoll = 0;
    let listenPitch = 0;
    let listenEyeSmile = 0;

    if (!reduced) {
      if (this.speakingWeight > 0.001) {
        speechYaw =
          Math.sin(this.elapsed * 1.55) *
          0.36 *
          this.speakingWeight *
          (0.35 + this.speechEnergy * 0.95);
        speechRoll =
          Math.sin(this.elapsed * 2.15 + 0.7) *
          0.3 *
          this.speakingWeight *
          (0.4 + this.speechEnergy * 0.9);
        speechPitch =
          (-this.speechAccent * 0.48 +
            Math.sin(this.elapsed * 3.1 + 0.2) * 0.16 * this.speechEnergy) *
          this.speakingWeight;
        speechSway =
          Math.sin(this.elapsed * 1.2 + 0.3) *
          0.34 *
          this.speakingWeight *
          (0.35 + this.speechEnergy * 0.85);
        speechBrow = (0.14 + this.speechAccent * 0.38) * this.speakingWeight;
        speechEyeSmile =
          (0.3 + this.speechEnergy * 0.22) *
          this.speakingWeight *
          (1 - ew * 0.7);
        speechSmileForm = 0.24 * this.speakingWeight * (1 - ew * 0.7);
      }
      if (this.thinkingWeight > 0.001) {
        thinkRoll = -0.28 * this.thinkingWeight;
        thinkYaw = 0.22 * this.thinkingWeight;
        thinkPitch = 0.08 * this.thinkingWeight;
        thinkBrowL = 0.2 * this.thinkingWeight;
        thinkBrowR = -0.06 * this.thinkingWeight;
      }
      if (this.listeningWeight > 0.001) {
        listenRoll = 0.12 * this.listeningWeight;
        listenPitch = (0.06 - this.listenNodEnv * 0.22) * this.listeningWeight;
        listenEyeSmile = 0.14 * this.listeningWeight;
      }
      if (lip.mouthOpen > 0.05) {
        syllableForm = Math.sin(this.elapsed * 9.6) * 0.32 * lip.mouthOpen;
      }
    }

    // 7. Combine into unified ParameterMap
    const eyeOpenBase = 1 + (preset.eyeOpenScale - 1) * ew;
    const eyeOpen = Math.max(0, Math.min(1.15, eyeOpenBase * blinkFactor));

    this.params = {
      headYaw: clampSigned(
        idleHeadYaw + this.gazeX * 0.32 + motionHeadYaw + speechYaw + thinkYaw,
      ),
      headPitch: clampSigned(
        idleHeadPitch +
          this.gazeY * 0.22 +
          preset.headPitch * ew -
          nodOffset +
          speechPitch +
          thinkPitch +
          listenPitch,
      ),
      headRoll: clampSigned(
        idleHeadRoll +
          preset.headRoll * ew +
          motionHeadRoll +
          speechRoll +
          thinkRoll +
          listenRoll,
      ),
      bodySwayX: clampSigned(
        idleSwayX + motionSway + speechSway + this.gazeX * 0.08,
      ),
      bodyBreath: breath,
      eyeOpenL: eyeOpen,
      eyeOpenR: eyeOpen,
      eyeSmileL: Math.min(
        1,
        preset.eyeSmile * ew + speechEyeSmile + listenEyeSmile,
      ),
      eyeSmileR: Math.min(
        1,
        preset.eyeSmile * ew + speechEyeSmile + listenEyeSmile,
      ),
      eyeGazeX: this.gazeX,
      eyeGazeY: this.gazeY,
      browY_L: clampSigned(preset.browY * ew + speechBrow + thinkBrowL),
      browY_R: clampSigned(preset.browY * ew + speechBrow + thinkBrowR),
      browAngle: preset.browAngle * ew,
      mouthOpen: lip.mouthOpen,
      mouthForm: clampSigned(
        preset.mouthForm * ew +
          lip.mouthForm * 0.65 +
          speechSmileForm +
          syllableForm,
      ),
      vowelA: lip.vowels.aa,
      vowelI: lip.vowels.ih,
      vowelU: lip.vowels.ou,
      vowelE: lip.vowels.ee,
      vowelO: lip.vowels.oh,
      blush: preset.blush * ew,
      armWaveL,
      armWaveR,
      nodOffset,
      thinkPose,
    };

    return this.params;
  }

  getParameters(): ParameterMap {
    return { ...this.params };
  }
}

function clampSigned(value: number): number {
  return Math.max(-1, Math.min(1, value));
}
