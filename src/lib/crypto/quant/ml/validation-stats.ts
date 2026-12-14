export interface ValidationBlock { loss: number; baselineLoss: number; net: number; count: number }

/** Resample nonoverlapping label blocks, preserving cross-asset dependence. */
export function bootstrapValidationLcb(blocks: ValidationBlock[]) {
  if (blocks.length < 3) return { skill: null, net: null };
  let state = 0x9e3779b9;
  const index = () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return Math.floor(((state >>> 0) / 4294967296) * blocks.length);
  };
  const skills: number[] = [], nets: number[] = [];
  for (let r = 0; r < 400; r++) {
    let loss = 0, baseline = 0, net = 0, count = 0;
    for (let k = 0; k < blocks.length; k++) {
      const b = blocks[index()]; loss += b.loss; baseline += b.baselineLoss; net += b.net; count += b.count;
    }
    skills.push(baseline > 1e-8 ? 1 - loss / baseline : 0);
    nets.push(net / Math.max(1, count));
  }
  skills.sort((a, b) => a - b); nets.sort((a, b) => a - b);
  return { skill: Number(skills[40].toFixed(4)), net: Number(nets[40].toFixed(4)) };
}
