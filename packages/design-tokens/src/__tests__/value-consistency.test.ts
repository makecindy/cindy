import { describe, expect, it } from 'vitest';

import { buildLayers, resolvedSemanticValues } from '../build-layers.ts';
import { dtcgColorObjectToString, toDtcgColorObject, type DtcgFile } from '../dtcg.ts';
import { SEMANTIC_ROLES } from '../semantic-roles.ts';
import {
  assertSemanticMatchesSnapshot,
  snapshotMismatch,
  validateDtcgSyntax,
} from '../guards.ts';
import { findRepoRoot } from '../paths.ts';
import { readSnapshot, snapshotById } from '../snapshot.ts';

describe('DS-3 · 逐值一致守卫', () => {
  const snapshot = readSnapshot(findRepoRoot());
  const layers = buildLayers(snapshotById(snapshot));

  it('每个 semantic 角色 light/dark 等于 DS-2b 冻结快照对应 id', () => {
    assertSemanticMatchesSnapshot(layers, snapshot);
    const resolved = resolvedSemanticValues(layers);
    expect(resolved.size).toBe(SEMANTIC_ROLES.length);
    for (const role of SEMANTIC_ROLES) {
      const frozen = snapshot.colors.find((entry) => entry.id === role.id);
      expect(frozen, snapshotMismatch(`快照缺少 ${role.id}`)).toBeTruthy();
      const value = resolved.get(role.id)!;
      expect(toDtcgColorObject(value.light)).toEqual(
        toDtcgColorObject(frozen!.light!),
      );
      expect(toDtcgColorObject(value.dark)).toEqual(
        toDtcgColorObject(frozen!.dark!),
      );
    }
  });

  it('自证伪：模拟改一个 semantic 值后守卫必然红', () => {
    const mutated = structuredClone(layers);
    const firstRef = Object.keys(mutated.reference).find((key) => !key.startsWith('$'));
    expect(firstRef).toBeTruthy();
    const leaf = mutated.reference[firstRef!] as { $value: { colorSpace: string; components: number[] } };
    leaf.$value = { colorSpace: 'srgb', components: [0.123, 0.123, 0.123] };
    expect(() => assertSemanticMatchesSnapshot(mutated, snapshot)).toThrow(
      /与 DS-2b 冻结快照不一致/,
    );
  });

  it('标准颜色对象与快照原始字符串互逆（往返还原）', () => {
    const samples = [
      '60 12.5% 97%',
      '0 0% 45%',
      '#f8f8f6',
      '#EA6B17',
      'rgba(220, 38, 38, 0.4)',
      'transparent',
    ];
    for (const original of samples) {
      const roundTrip = dtcgColorObjectToString(toDtcgColorObject(original));
      expect(roundTrip.toLowerCase()).toBe(original.toLowerCase());
    }
  });

  it('自证伪：$type: "other" 不再被结构守卫放行', () => {
    const badLayer: DtcgFile = {
      $description: 'error fixture: legacy $type other must be rejected',
      'hsl-triplet': {
        $type: 'other' as unknown as 'color',
        $value: '60 12.5% 97%',
      },
    };
    const issues = validateDtcgSyntax(badLayer, 'legacy-other');
    expect(
      issues.some((issue) => issue.code === 'invalid-syntax'),
    ).toBe(true);
  });

  it('自证伪：分量超出色彩空间合法范围被拒（hsl s/l 是 0–100，srgb 是 0–1）', () => {
    const srgbOverflow: DtcgFile = {
      $description: 'error fixture: srgb channel overflow',
      bad: {
        $type: 'color',
        $value: { colorSpace: 'srgb', components: [1.2, 0, 0] },
      },
    };
    expect(
      validateDtcgSyntax(srgbOverflow, 'srgb-overflow').some(
        (issue) => issue.code === 'invalid-syntax',
      ),
    ).toBe(true);

    const hue360: DtcgFile = {
      $description: 'error fixture: hue must be [0,360) — 360 itself is illegal',
      bad: {
        $type: 'color',
        $value: { colorSpace: 'hsl', components: [360, 0, 0] },
      },
    };
    expect(
      validateDtcgSyntax(hue360, 'hue-360').some(
        (issue) => issue.code === 'invalid-syntax',
      ),
    ).toBe(true);

    const lightnessOver100: DtcgFile = {
      $description: 'error fixture: hsl lightness beyond 100',
      bad: {
        $type: 'color',
        $value: { colorSpace: 'hsl', components: [60, 12.5, 100.5] },
      },
    };
    expect(
      validateDtcgSyntax(lightnessOver100, 'lightness-over-100').some(
        (issue) => issue.code === 'invalid-syntax',
      ),
    ).toBe(true);

    const legal: DtcgFile = {
      $description: 'legal ranges pass',
      okHsl: { $type: 'color', $value: { colorSpace: 'hsl', components: [60, 12.5, 97] } },
      okSrgb: { $type: 'color', $value: { colorSpace: 'srgb', components: [0.973, 0.973, 0.965] } },
    };
    expect(validateDtcgSyntax(legal, 'legal-ranges')).toEqual([]);
  });
});
