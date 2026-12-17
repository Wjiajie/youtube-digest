import type { ParameterMap, PhysicsChainSpec } from "./schema.ts";

export interface PhysicsOutput {
  angleRad: number;
  tipX: number;
  tipY: number;
}

interface PendulumNode {
  angle: number;
  velocity: number;
}

interface ChainRuntime {
  spec: PhysicsChainSpec;
  nodes: PendulumNode[];
  prevInput: number;
  phaseOffset: number;
}

/**
 * Clean-room multi-pendulum coupled spring-damper solver for 2D hair, ribbons,
 * sleeves, and skirt hems.
 */
export class PendulumPhysicsSolver {
  private chains = new Map<string, ChainRuntime>();
  private elapsed = 0;

  constructor(specs: PhysicsChainSpec[]) {
    specs.forEach((spec, index) => {
      const nodes: PendulumNode[] = [];
      for (let i = 0; i < spec.segments; i++) {
        nodes.push({ angle: 0, velocity: 0 });
      }
      this.chains.set(spec.id, {
        spec,
        nodes,
        prevInput: 0,
        phaseOffset: index * 1.37,
      });
    });
  }

  reset(): void {
    this.elapsed = 0;
    for (const runtime of this.chains.values()) {
      runtime.prevInput = 0;
      for (const node of runtime.nodes) {
        node.angle = 0;
        node.velocity = 0;
      }
    }
  }

  step(
    rawDt: number,
    params: ParameterMap,
    options?: { enabled?: boolean; reducedMotion?: boolean },
  ): Map<string, PhysicsOutput> {
    const outputs = new Map<string, PhysicsOutput>();
    if (options?.enabled === false || options?.reducedMotion) {
      for (const runtime of this.chains.values()) {
        outputs.set(runtime.spec.targetPartId, { angleRad: 0, tipX: 0, tipY: 0 });
      }
      return outputs;
    }

    const dt = Math.min(Math.max(rawDt, 0), 0.05);
    if (dt === 0) {
      for (const runtime of this.chains.values()) {
        outputs.set(runtime.spec.targetPartId, this.computeOutput(runtime));
      }
      return outputs;
    }

    this.elapsed += dt;

    // Two semi-implicit Euler substeps for unconditional stability across stiffness ranges
    const substeps = 2;
    const h = dt / substeps;

    for (const runtime of this.chains.values()) {
      const { spec, nodes } = runtime;
      let inputSignal = 0;
      for (const coupling of spec.inputCoupling) {
        inputSignal += (params[coupling.param] ?? 0) * coupling.weight;
      }
      const inputVelocity = (inputSignal - runtime.prevInput) / dt;
      runtime.prevInput = inputSignal;

      const wind =
        spec.windAmplitude *
        (Math.sin(this.elapsed * 1.45 + runtime.phaseOffset) * 0.65 +
          Math.sin(this.elapsed * 2.9 + runtime.phaseOffset * 1.7) * 0.35);

      for (let s = 0; s < substeps; s++) {
        let parentAngle = inputSignal * 0.36;
        let parentTorque = -Math.max(-20, Math.min(20, inputVelocity)) * 0.65;

        for (let i = 0; i < nodes.length; i++) {
          const node = nodes[i]!;
          const segStiffness = spec.stiffness / (1 + i * 0.25);
          const segDamping = spec.damping * (1 + i * 0.12);
          const restoring =
            -segStiffness * (node.angle - parentAngle * 0.72) -
            spec.gravity * 0.12 * Math.sin(node.angle);
          const dampingForce = -segDamping * node.velocity;
          const external = (parentTorque + wind * (1 + i * 0.35)) / spec.mass;

          const accel = restoring + dampingForce + external;
          node.velocity += accel * h;
          node.angle += node.velocity * h;

          // Soft clamp to prevent wild inversion
          const limit = spec.maxAngleRad;
          if (node.angle > limit) {
            node.angle = limit;
            if (node.velocity > 0) node.velocity *= -0.25;
          } else if (node.angle < -limit) {
            node.angle = -limit;
            if (node.velocity < 0) node.velocity *= -0.25;
          }

          parentAngle = node.angle;
          parentTorque = -node.velocity * 0.15;
        }
      }

      outputs.set(spec.targetPartId, this.computeOutput(runtime));
    }

    return outputs;
  }

  private computeOutput(runtime: ChainRuntime): PhysicsOutput {
    const { spec, nodes } = runtime;
    let tipX = 0;
    let tipY = 0;
    let weightedAngle = 0;
    let weightSum = 0;
    const segLen = 1 / nodes.length;
    for (let i = 0; i < nodes.length; i++) {
      const a = nodes[i]!.angle;
      const w = i + 1;
      weightedAngle += a * w;
      weightSum += w;
      tipX += Math.sin(a) * segLen;
      tipY += (1 - Math.cos(a)) * segLen;
    }
    const angleRad = Math.max(
      -spec.maxAngleRad,
      Math.min(spec.maxAngleRad, weightSum > 0 ? weightedAngle / weightSum : 0),
    );
    return { angleRad, tipX, tipY };
  }
}
