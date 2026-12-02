import type { AioTextRegion } from '../../../types/dashboard.types';
import type { RenderTextStyle } from '../../../typography/renderStyle';
import type { GlobalReplacePage } from '../search-replace/searchReplaceEngine';

export type BatchConditionField =
  | 'text_contains'
  | 'text_regex'
  | 'category'
  | 'font_family'
  | 'font_size_gte'
  | 'font_size_lte'
  | 'color'
  | 'confidence_lt'
  | 'confidence_gte'
  | 'line_count_gte';

export interface BatchConditionRule {
  readonly id: string;
  readonly field: BatchConditionField;
  readonly value: string;
}

export type BatchCombinator = 'AND' | 'OR';

export type BatchActionSpec =
  | { readonly type: 'set_fields'; readonly patchStyle: Partial<RenderTextStyle>; readonly category?: AioTextRegion['renderMode'] }
  | { readonly type: 'replace_text'; readonly find: string; readonly replace: string }
  | { readonly type: 'apply_preset'; readonly presetId: string; readonly patchStyle: Partial<RenderTextStyle> };

export interface ConditionalBatchRuleSet {
  readonly name: string;
  readonly combinator: BatchCombinator;
  readonly rules: readonly BatchConditionRule[];
  readonly action: BatchActionSpec;
}

export interface BatchPreviewItem {
  readonly matchId: string;
  readonly imageId: string;
  readonly regionId: string;
  readonly beforeText: string;
  readonly afterText: string;
  readonly beforeStyleSummary: string;
  readonly afterStyleSummary: string;
}

export const MAX_BATCH_RULES = 10;

const evaluateRule = (
  region: AioTextRegion,
  rule: BatchConditionRule,
): boolean => {
  const text = region.renderText ?? region.translatedText ?? '';
  const val = rule.value.trim();
  switch (rule.field) {
    case 'text_contains':
      return text.toLowerCase().includes(val.toLowerCase());
    case 'text_regex': {
      try {
        return new RegExp(val, 'i').test(text);
      } catch {
        return false;
      }
    }
    case 'category':
      return (region.renderMode ?? region.structuralType ?? '').toLowerCase() === val.toLowerCase();
    case 'font_family':
      return (region.renderStyle?.fontFamily ?? '').toLowerCase().includes(val.toLowerCase());
    case 'font_size_gte': {
      const num = Number(val);
      return Number.isFinite(num) && (region.renderStyle?.fontSize ?? 0) >= num;
    }
    case 'font_size_lte': {
      const num = Number(val);
      return Number.isFinite(num) && (region.renderStyle?.fontSize ?? 0) <= num;
    }
    case 'color':
      return (region.renderStyle?.color ?? '').toLowerCase() === val.toLowerCase();
    case 'confidence_lt': {
      const num = Number(val);
      const score = region.ocrScore ?? region.score;
      return Number.isFinite(num) && score < num;
    }
    case 'confidence_gte': {
      const num = Number(val);
      const score = region.ocrScore ?? region.score;
      return Number.isFinite(num) && score >= num;
    }
    case 'line_count_gte': {
      const num = Number(val);
      const lines = text.split(/\r?\n/).length;
      return Number.isFinite(num) && lines >= num;
    }
  }
};

export const matchesConditionalRules = (
  region: AioTextRegion,
  combinator: BatchCombinator,
  rules: readonly BatchConditionRule[],
): boolean => {
  const active = rules.slice(0, MAX_BATCH_RULES).filter((r) => r.value.trim().length > 0);
  if (active.length === 0) return false;
  if (combinator === 'AND') {
    return active.every((r) => evaluateRule(region, r));
  }
  return active.some((r) => evaluateRule(region, r));
};

const summarizeStyle = (style: RenderTextStyle | undefined, category?: string): string => {
  if (!style) return category ?? 'default';
  return `${style.fontFamily} ${style.fontSize}px ${style.color}${category ? ` [${category}]` : ''}`;
};

const applyActionToRegion = (
  region: AioTextRegion,
  action: BatchActionSpec,
): AioTextRegion => {
  const text = region.renderText ?? region.translatedText ?? '';
  if (action.type === 'replace_text') {
    const nextText = action.find ? text.split(action.find).join(action.replace) : text;
    return {
      ...region,
      translatedText: nextText,
      renderText: nextText,
    };
  }
  if (action.type === 'set_fields') {
    return {
      ...region,
      renderMode: action.category ?? region.renderMode,
      renderStyle: region.renderStyle
        ? { ...region.renderStyle, ...action.patchStyle }
        : undefined,
    };
  }
  return {
    ...region,
    stylePresetId: action.presetId,
    renderStyle: region.renderStyle
      ? { ...region.renderStyle, ...action.patchStyle }
      : undefined,
  };
};

export const previewConditionalBatch = (
  pages: readonly GlobalReplacePage[],
  ruleSet: ConditionalBatchRuleSet,
): BatchPreviewItem[] => {
  const previews: BatchPreviewItem[] = [];
  for (const page of pages) {
    for (const region of page.regions) {
      if (!matchesConditionalRules(region, ruleSet.combinator, ruleSet.rules)) {
        continue;
      }
      const next = applyActionToRegion(region, ruleSet.action);
      previews.push({
        matchId: `${page.imageId}::${region.id}`,
        imageId: page.imageId,
        regionId: region.id,
        beforeText: region.renderText ?? region.translatedText ?? '',
        afterText: next.renderText ?? next.translatedText ?? '',
        beforeStyleSummary: summarizeStyle(region.renderStyle, region.renderMode),
        afterStyleSummary: summarizeStyle(next.renderStyle, next.renderMode),
      });
    }
  }
  return previews;
};

export const applyConditionalBatch = (
  pages: readonly GlobalReplacePage[],
  ruleSet: ConditionalBatchRuleSet,
  selectedMatchIds?: ReadonlySet<string>,
): GlobalReplacePage[] =>
  pages.map((page) => ({
    imageId: page.imageId,
    regions: page.regions.map((region) => {
      const key = `${page.imageId}::${region.id}`;
      if (selectedMatchIds && !selectedMatchIds.has(key)) return region;
      if (!matchesConditionalRules(region, ruleSet.combinator, ruleSet.rules)) {
        return region;
      }
      return applyActionToRegion(region, ruleSet.action);
    }),
  }));

export const serializeBatchPresetYaml = (
  ruleSet: ConditionalBatchRuleSet,
): string => {
  const lines = [
    `name: ${JSON.stringify(ruleSet.name)}`,
    `combinator: ${ruleSet.combinator}`,
    'rules:',
  ];
  for (const r of ruleSet.rules.slice(0, MAX_BATCH_RULES)) {
    lines.push(`  - id: ${JSON.stringify(r.id)}`);
    lines.push(`    field: ${r.field}`);
    lines.push(`    value: ${JSON.stringify(r.value)}`);
  }
  lines.push(`action_type: ${ruleSet.action.type}`);
  lines.push(`action_json: ${JSON.stringify(ruleSet.action)}`);
  return lines.join('\n');
};

export const parseBatchPresetYaml = (
  yamlText: string,
): ConditionalBatchRuleSet | null => {
  const lines = yamlText.split(/\r?\n/);
  let name = 'Batch Preset';
  let combinator: BatchCombinator = 'AND';
  const rules: BatchConditionRule[] = [];
  let currentRule: { id?: string; field?: string; value?: string } | null = null;
  let action: BatchActionSpec | null = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('name:')) {
      const raw = line.slice(5).trim();
      name = raw.startsWith('"') ? String(JSON.parse(raw)) : raw;
    } else if (line.startsWith('combinator:')) {
      const raw = line.slice(11).trim().toUpperCase();
      combinator = raw === 'OR' ? 'OR' : 'AND';
    } else if (line.startsWith('- id:')) {
      if (currentRule?.field) {
        rules.push({
          id: currentRule.id ?? `rule-${rules.length + 1}`,
          field: currentRule.field as BatchConditionField,
          value: currentRule.value ?? '',
        });
      }
      const raw = line.slice(5).trim();
      currentRule = { id: raw.startsWith('"') ? String(JSON.parse(raw)) : raw };
    } else if (line.startsWith('field:') && currentRule) {
      currentRule.field = line.slice(6).trim();
    } else if (line.startsWith('value:') && currentRule) {
      const raw = line.slice(6).trim();
      currentRule.value = raw.startsWith('"') ? String(JSON.parse(raw)) : raw;
    } else if (line.startsWith('action_json:')) {
      const raw = line.slice(12).trim();
      action = JSON.parse(raw) as BatchActionSpec;
    }
  }
  if (currentRule?.field) {
    rules.push({
      id: currentRule.id ?? `rule-${rules.length + 1}`,
      field: currentRule.field as BatchConditionField,
      value: currentRule.value ?? '',
    });
  }
  if (!action) return null;
  return { name, combinator, rules: rules.slice(0, MAX_BATCH_RULES), action };
};
