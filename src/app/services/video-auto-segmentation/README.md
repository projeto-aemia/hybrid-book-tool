# Video Auto-Segmentation Service

The `VideoAutoSegmentationService` coordinates automatic sign language video segmentation across modular heuristic or ML models (`VideoAutoSegmentationModel`), consuming cached kinematic pose landmarks from `LandmarkExtractionService` and applying cuts through `VideoSegmentationService` with full Undo/Redo integration.

---

## 1. Architectural Overview & Single Source of Truth

The module is structured into four strictly decoupled layers so that tuning or adding model parameters only ever requires editing the model itself:

```
┌─────────────────────────────────────────────────────────────────────────┐
│                    Concrete Model Implementation                        │
│        (e.g. models/wrist-vertical-advantage-to-elbow-model.ts)         │
│  Single source of truth for ID, parameters[], defaults, bounds & logic  │
└───────────────┬─────────────────────────────────────────┬───────────────┘
                │ implements                              │ uses pure primitives
                ▼                                         ▼
┌───────────────────────────────┐         ┌───────────────────────────────┐
│   VideoAutoSegmentationModel  │         │     algorithms/introselect    │
│    (model.interface.ts)       │         │  Domain-agnostic O(N) select  │
│  Discriminated parameter defs │         │  & quantile utilities         │
└───────────────┬───────────────┘         └───────────────────────────────┘
                │ normalized via model-parameter-utils.ts
                ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                     VideoAutoSegmentationService                        │
│     Model-agnostic orchestration, signals, & (file, model) caching      │
└───────────────┬─────────────────────────────────────────────────────────┘
                │ exposes selectedModelId, selectedModelParameters,
                │ parameterValues, estimatedParameters
                ▼
┌──────────────────────────────────────────────────────────────────────────┐
│                       Timeline Component (UI)                            │
│  Model-specific control layout bound strictly to ModelParameterDefinition│
└──────────────────────────────────────────────────────────────────────────┘
```

---

## 2. Rules for Keeping Models Decoupled

To preserve a strict **Single Source of Truth** for parameters and prevent coupling drift over time, adhere to these invariants across every layer:

### 2.1 Concrete Models (`models/`)
- Every model **must** implement `VideoAutoSegmentationModel` and declare its complete tunable parameter schema in `readonly parameters: readonly ModelParameterDefinition[]` (use `[]` if a model has no user-tunable parameters).
- Store each parameter definition in a single `static readonly` object (e.g., `WristVerticalAdvantageToElbowModel.LAMBDA_PARAMETER`) and reference that exact object in `parameters`, `estimateParameters()`, and `segment()`. Never duplicate `min`, `max`, `step`, or `defaultValue` across methods.
- Normalize raw inputs and estimated outputs through `normalizeParameterValue()` from `model-parameter-utils.ts` (and optionally implement `normalizeParameter()` for cross-parameter constraints).
- Export `public static readonly MODEL_ID` and parameter ID constants (e.g., `PARAM_LAMBDA`) so consumers never duplicate magic strings.

### 2.2 Model Contract & Parameter Utilities (`video-auto-segmentation-model.interface.ts`, `model-parameter-utils.ts`)
- Never add model-specific fields (such as `lambda` or `minRegionLength`) to `VideoAutoSegmentationInput`, `VideoAutoSegmentationParameterValues`, or `VideoAutoSegmentationEstimatedParameters`.
- Use the discriminated union `ModelParameterDefinition` (`'number' | 'boolean' | 'string' | 'select'`) so numeric bounds (`min`, `max`, `step`, optional `precision`, `unit`) and discrete options (`options`) are type-checked.
- `normalizeParameterValue()` derives decimal precision from `precision ?? getStepPrecision(step)` rather than assuming a fixed number of decimals.

### 2.3 Pure Algorithms (`algorithms/`)
- Keep files under `algorithms/` strictly domain-agnostic (e.g., `introselect.ts` provides `introselect`, `findQuantiles`, `findQuantile`, `findPercentile`).
- Never embed model-specific heuristics, parameter bounds, or fallback defaults inside `algorithms/`. Parameter estimation formulas and their bounds belong in the model (or accept explicit bounds from the caller).

### 2.4 Orchestration Service (`video-auto-segmentation.ts`)
- `VideoAutoSegmentationService` must remain **100% model-agnostic**:
  - Do not hardcode any model ID (initialize `selectedModelId` from `models()[0].id`).
  - Do not declare model-specific constants (`MIN_*`, `MAX_*`, `DEFAULT_*`), signals, or methods.
  - Use `parameterValues()`, `estimatedParameters()`, `manuallyModifiedParameters()`, `setParameter()`, `resetParameterToEstimated()`, and `recalculateWithParameters()`.
  - Cache estimated parameters keyed by `${mediaFileId}::${modelId}` so switching models never serves stale estimates from another model, and invalidate file cache entries on `forceReextract`.

### 2.5 UI Components (`Timeline`)
- While `Timeline` currently implements dedicated UI sections per model (`@switch (autoSegmentationService.selectedModelId())`), it must **never** hardcode `min`, `max`, `step`, `defaultValue`, or display labels in TypeScript or HTML.
- Read parameter metadata dynamically from `autoSegmentationService.selectedModelParameters()` (or `getParameterDefinition()`), and route changes through generic `setParameter()`, `resetParameterToEstimated()`, and `recalculateWithParameters()` calls.

---

## 3. Checklist for Adding a New Auto-Segmentation Model

1. **Create the model** in `models/<model-name>.ts` implementing `VideoAutoSegmentationModel`:
   - Export `MODEL_ID` and parameter ID constants.
   - Define `readonly parameters: readonly ModelParameterDefinition[]` using `NumberModelParameterDefinition`, `BooleanModelParameterDefinition`, `StringModelParameterDefinition`, or `SelectModelParameterDefinition`.
   - Read parameters in `segment(input)` from `input.parameters?.[PARAM_ID]` and normalize via `normalizeParameterValue()`.
   - If implementing `estimateParameters(input)`, clamp/normalize all returned values against the same `ModelParameterDefinition` objects.
2. **Register the model** in `VideoAutoSegmentationService` (either in the initial `models` array or via `registerModel()`).
3. **Add unit tests** in `models/<model-name>.spec.ts` verifying parameter metadata, estimation bounds, and segmentation behavior.
4. **Update `Timeline` UI** (`timeline.ts` and `timeline.html`) with a new `@case` for `MODEL_ID` if the model exposes user-tunable controls, binding all attributes (`[min]`, `[max]`, `[step]`, `[value]`, labels) strictly from `ModelParameterDefinition`.

---

## 4. Built-in Model: `WristVerticalAdvantageToElbowModel`

`WristVerticalAdvantageToElbowModel` detects active sign language signing intervals from 5 FPS MediaPipe pose landmarks:

1. **Continuity Preprocessing**: Forward/backward fills missing frames (`null` or incomplete pose detections).
2. **Instantaneous Energy Reduction**: Computes shoulder-normalized vertical advantage of both wrists relative to elbows (`dWe = elbow.y - wrist.y`, normalized by 3D shoulder distance `dS`), taking squared RMS energy.
3. **Short-Time Energy (STE)**: Applies a centered 1-second moving average window over instantaneous energy.
4. **Automatic Threshold Estimation (`estimateParameters`)**: Uses `findQuantiles(energy, [0.10, 0.95])` (powered by 3-way Dutch National Flag `introselect` in `algorithms/introselect.ts`) to compute `Q(0.10) + 0.25 * (Q(0.95) - Q(0.10))`, normalized strictly to `LAMBDA_PARAMETER`.
5. **Region Filtering & Merging**: Thresholds `STE > lambda`, merges regions shorter than `DEFAULT_MIN_REGION_LENGTH` (4 samples), and emits `SegmentInterval[]` in seconds (`>= MIN_SEGMENT_DURATION_OFFSET`).
