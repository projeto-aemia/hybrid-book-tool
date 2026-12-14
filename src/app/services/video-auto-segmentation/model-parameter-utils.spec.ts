import {
  buildDefaultParameterValues,
  getStepPrecision,
  normalizeEstimatedParameters,
  normalizeParameterMap,
  normalizeParameterValue,
} from './model-parameter-utils';
import {
  type BooleanModelParameterDefinition,
  type NumberModelParameterDefinition,
  type SelectModelParameterDefinition,
  type StringModelParameterDefinition,
  type VideoAutoSegmentationModel,
} from './video-auto-segmentation-model.interface';

describe('model-parameter-utils', () => {
  const numberDef: NumberModelParameterDefinition = {
    id: 'threshold',
    name: 'Threshold',
    type: 'number',
    defaultValue: 1.0,
    min: 0.0,
    max: 5.0,
    step: 0.05,
  };

  const boolDef: BooleanModelParameterDefinition = {
    id: 'smooth',
    name: 'Smooth',
    type: 'boolean',
    defaultValue: true,
  };

  const stringDef: StringModelParameterDefinition = {
    id: 'label',
    name: 'Label',
    type: 'string',
    defaultValue: 'default',
  };

  const selectDef: SelectModelParameterDefinition = {
    id: 'mode',
    name: 'Mode',
    type: 'select',
    defaultValue: 'fast',
    options: [
      { value: 'fast', label: 'Fast' },
      { value: 'accurate', label: 'Accurate' },
    ],
  };

  const mockModel: VideoAutoSegmentationModel = {
    id: 'test-model',
    name: 'Test Model',
    description: 'Model for parameter utility tests',
    parameters: [numberDef, boolDef, stringDef, selectDef],
    segment: () => ({ activeRegions: [], segments: [] }),
  };

  describe('getStepPrecision', () => {
    it('should compute decimal precision from positive step values', () => {
      expect(getStepPrecision(1)).toBe(0);
      expect(getStepPrecision(0.5)).toBe(1);
      expect(getStepPrecision(0.05)).toBe(2);
      expect(getStepPrecision(0.005)).toBe(3);
      expect(getStepPrecision(1e-4)).toBe(4);
    });

    it('should fall back to 2 decimals for invalid or non-positive steps', () => {
      expect(getStepPrecision(0)).toBe(2);
      expect(getStepPrecision(-0.1)).toBe(2);
      expect(getStepPrecision(Number.NaN)).toBe(2);
    });
  });

  describe('normalizeParameterValue', () => {
    it('should clamp and round numeric values using the parameter definition', () => {
      expect(normalizeParameterValue(numberDef, 6.2)).toBe(5.0);
      expect(normalizeParameterValue(numberDef, -1.0)).toBe(0.0);
      expect(normalizeParameterValue(numberDef, 2.346)).toBe(2.35);
      expect(normalizeParameterValue(numberDef, Number.NaN)).toBe(1.0);
    });

    it('should honor explicit precision when declared on number definitions', () => {
      const highPrecisionDef: NumberModelParameterDefinition = {
        ...numberDef,
        step: 0.1,
        precision: 3,
      };
      expect(normalizeParameterValue(highPrecisionDef, 1.23456)).toBe(1.235);
    });

    it('should validate boolean, string, and select definitions with default fallbacks', () => {
      expect(normalizeParameterValue(boolDef, false)).toBe(false);
      expect(normalizeParameterValue(boolDef, 'invalid')).toBe(true);

      expect(normalizeParameterValue(stringDef, 'custom')).toBe('custom');
      expect(normalizeParameterValue(stringDef, 123)).toBe('default');

      expect(normalizeParameterValue(selectDef, 'accurate')).toBe('accurate');
      expect(normalizeParameterValue(selectDef, 'unknown')).toBe('fast');
    });
  });

  describe('buildDefaultParameterValues & normalizeParameterMap', () => {
    it('should build defaults strictly from parameter definitions', () => {
      expect(buildDefaultParameterValues(mockModel.parameters)).toEqual({
        threshold: 1.0,
        smooth: true,
        label: 'default',
        mode: 'fast',
      });
    });

    it('should merge overrides and apply custom model normalization hooks', () => {
      const customModel: VideoAutoSegmentationModel = {
        ...mockModel,
        normalizeParameter: (id, value) => (id === 'threshold' ? Math.round((value as number) * 2) / 2 : value),
      };

      expect(normalizeParameterMap(customModel, { threshold: 2.34, mode: 'accurate', extra: 99 })).toEqual({
        threshold: 2.5,
        smooth: true,
        label: 'default',
        mode: 'accurate',
      });
    });
  });

  describe('normalizeEstimatedParameters', () => {
    it('should normalize declared estimated parameters and drop unknown or invalid keys', () => {
      const result = normalizeEstimatedParameters(mockModel, {
        threshold: 9.5,
        mode: 'invalid-option',
        unknownKey: 42,
      });

      expect(result).toEqual({
        threshold: 5.0,
        mode: 'fast',
      });
    });
  });
});
