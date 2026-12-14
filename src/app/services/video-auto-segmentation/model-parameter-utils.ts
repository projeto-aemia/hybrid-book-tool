import {
  type ModelParameterDefinition,
  type ModelParameterValue,
  type VideoAutoSegmentationEstimatedParameters,
  type VideoAutoSegmentationModel,
  type VideoAutoSegmentationParameterValues,
} from './video-auto-segmentation-model.interface';

/**
 * Computes the number of decimal places implied by a numeric step value.
 *
 * @param step The step increment declared on a numeric parameter definition.
 * @returns Non-negative integer number of decimal places.
 */
export function getStepPrecision(step: number): number {
  if (!Number.isFinite(step) || step <= 0) {
    return 2;
  }

  const stepStr = step.toString();
  const expIndex = stepStr.indexOf('e-');
  if (expIndex !== -1) {
    const base = stepStr.slice(0, expIndex);
    const exponent = parseInt(stepStr.slice(expIndex + 2), 10);
    const dotIndex = base.indexOf('.');
    const baseDecimals = dotIndex === -1 ? 0 : base.length - dotIndex - 1;
    return baseDecimals + exponent;
  }

  const dotIndex = stepStr.indexOf('.');
  return dotIndex === -1 ? 0 : stepStr.length - dotIndex - 1;
}

/**
 * Normalizes a raw candidate value against a {@link ModelParameterDefinition}, enforcing type safety,
 * range bounds, numeric precision, and discrete option validity.
 *
 * @param definition The parameter definition serving as the single source of truth.
 * @param value The raw candidate value to normalize.
 * @returns A valid normalized parameter value, falling back to `definition.defaultValue` when invalid.
 */
export function normalizeParameterValue(
  definition: ModelParameterDefinition,
  value: unknown,
): ModelParameterValue {
  switch (definition.type) {
    case 'number': {
      const numericValue = typeof value === 'number' ? value : Number.NaN;
      if (!Number.isFinite(numericValue)) {
        return definition.defaultValue;
      }

      const precision = definition.precision ?? getStepPrecision(definition.step);
      const rounded = Number(numericValue.toFixed(precision));
      return Math.max(definition.min, Math.min(definition.max, rounded));
    }

    case 'boolean': {
      return typeof value === 'boolean' ? value : definition.defaultValue;
    }

    case 'string': {
      return typeof value === 'string' ? value : definition.defaultValue;
    }

    case 'select': {
      const isValidOption = definition.options.some((opt) => opt.value === value);
      return isValidOption ? (value as string | number) : definition.defaultValue;
    }
  }
}

/**
 * Builds the default parameter values dictionary from a model's parameter definitions.
 *
 * @param parameters The parameter definitions declared by a model.
 * @returns A fresh parameter dictionary initialized to each parameter's `defaultValue`.
 */
export function buildDefaultParameterValues(
  parameters: readonly ModelParameterDefinition[],
): VideoAutoSegmentationParameterValues {
  const defaults: VideoAutoSegmentationParameterValues = {};
  for (const param of parameters) {
    defaults[param.id] = normalizeParameterValue(param, param.defaultValue);
  }
  return defaults;
}

/**
 * Resolves and normalizes a complete parameter dictionary for a model by merging defaults with any
 * caller-supplied values and invoking `model.normalizeParameter` when present.
 *
 * @param model Target auto-segmentation model.
 * @param raw Optional raw parameter overrides.
 * @returns Normalized parameter map containing an entry for every declared parameter of `model`.
 */
export function normalizeParameterMap(
  model: VideoAutoSegmentationModel,
  raw?: Readonly<Record<string, unknown>>,
): VideoAutoSegmentationParameterValues {
  const normalized: VideoAutoSegmentationParameterValues = {};
  for (const param of model.parameters) {
    const candidate = raw && Object.prototype.hasOwnProperty.call(raw, param.id)
      ? raw[param.id]
      : param.defaultValue;
    const baseNormalized = normalizeParameterValue(param, candidate);
    normalized[param.id] = typeof model.normalizeParameter === 'function'
      ? model.normalizeParameter(param.id, baseNormalized)
      : baseNormalized;
  }
  return normalized;
}

/**
 * Normalizes a partial estimated parameter dictionary returned by `model.estimateParameters` against the
 * model's declared parameter definitions, filtering out unknown or invalid entries.
 *
 * @param model Target auto-segmentation model.
 * @param raw Partial dictionary returned by `estimateParameters`.
 * @returns Normalized partial dictionary containing only declared parameters with valid values.
 */
export function normalizeEstimatedParameters(
  model: VideoAutoSegmentationModel,
  raw: VideoAutoSegmentationEstimatedParameters | undefined,
): VideoAutoSegmentationEstimatedParameters {
  if (!raw) {
    return {};
  }

  const normalized: VideoAutoSegmentationEstimatedParameters = {};
  for (const param of model.parameters) {
    if (!Object.prototype.hasOwnProperty.call(raw, param.id)) {
      continue;
    }
    const rawValue = raw[param.id];
    if (rawValue === undefined || rawValue === null || (typeof rawValue === 'number' && Number.isNaN(rawValue))) {
      continue;
    }
    const baseNormalized = normalizeParameterValue(param, rawValue);
    normalized[param.id] = typeof model.normalizeParameter === 'function'
      ? model.normalizeParameter(param.id, baseNormalized)
      : baseNormalized;
  }
  return normalized;
}
