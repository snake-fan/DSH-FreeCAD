import type { PartDesignDefinition, PartProfile } from '../../packages/contracts/src/index.js';

/** Reusable declarative examples, exercised by the real native integration. */
export const plateDesign: PartDesignDefinition = {
  parameters: [
    { name: 'Width', value: 100 }, { name: 'Depth', value: 60 },
    { name: 'Thickness', value: 6 }, { name: 'HoleDiameter', value: 6 }, { name: 'Inset', value: 12 },
  ],
  bodies: [{ id: 'Plate', label: '安装底板', features: [
    { id: 'PlatePad', kind: 'pad', z: '0', length: 'Thickness',
      profiles: [{ kind: 'rectangle', x: '0', y: '0', width: 'Width', height: 'Depth' }] },
    { id: 'MountingHoles', kind: 'pocket', z: 'Thickness', length: 'Thickness',
      profiles: ['Inset', 'Width - Inset'].flatMap(x => ['Inset', 'Depth - Inset'].map(y =>
        ({ kind: 'circle', x, y, diameter: 'HoleDiameter' } satisfies PartProfile))) },
  ] }],
};

export const enclosureDesign: PartDesignDefinition = {
  parameters: [
    { name: 'Width', value: 80 }, { name: 'Depth', value: 50 }, { name: 'Height', value: 30 },
    { name: 'Wall', value: 3 }, { name: 'BaseThickness', value: 3 }, { name: 'LidThickness', value: 3 },
    { name: 'LipHeight', value: 2 }, { name: 'Clearance', value: 0.25 }, { name: 'DisplayGap', value: 8 },
  ],
  bodies: [
    { id: 'CaseBody', label: '外壳', features: [
      { id: 'CasePad', kind: 'pad', z: '0', length: 'Height',
        profiles: [{ kind: 'rectangle', x: '0', y: '0', width: 'Width', height: 'Depth' }] },
      { id: 'Cavity', kind: 'pocket', z: 'Height', length: 'Height - BaseThickness',
        profiles: [{ kind: 'rectangle', x: 'Wall', y: 'Wall', width: 'Width - 2 * Wall', height: 'Depth - 2 * Wall' }] },
    ] },
    { id: 'LidBody', label: '上盖', features: [
      { id: 'LidLip', kind: 'pad', z: 'Height + DisplayGap - LipHeight', length: 'LipHeight',
        profiles: [{ kind: 'rectangle', x: 'Wall + Clearance', y: 'Wall + Clearance',
          width: 'Width - 2 * (Wall + Clearance)', height: 'Depth - 2 * (Wall + Clearance)' }] },
      { id: 'LidPad', kind: 'pad', z: 'Height + DisplayGap', length: 'LidThickness',
        profiles: [{ kind: 'rectangle', x: '0', y: '0', width: 'Width', height: 'Depth' }] },
    ] },
  ],
};
