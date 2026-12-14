# Timeline Component (`app-timeline`)

The `Timeline` component renders the interactive multi-file video filmstrip track, segment overlays, draggable boundary tabs, playback ruler, and the collapsible Auto-Segmentation ("Segmentação automática") control panel.

---

## 1. Auto-Segmentation Panel & Coupling Boundaries

The auto-segmentation panel inside `timeline.html` intentionally provides model-specific UI controls rather than a fully generic form generator, allowing tailored UX per segmentation model while keeping coupling strictly bounded.

### Single Source of Truth Rules

To avoid parameter drift across the UI, service, and models, `Timeline` **must** obey the following rules:

1. **Zero Hardcoded Parameter Metadata**:
   - Never hardcode `min`, `max`, `step`, `defaultValue`, `unit`, `options`, or parameter display labels in `timeline.html` or `timeline.ts`.
   - Always resolve the active parameter's `ModelParameterDefinition` from `autoSegmentationService.selectedModelParameters()` (for example, `wristLambdaParamDef()`).
2. **Minimal Model Identification**:
   - `timeline.html` switches on `autoSegmentationService.selectedModelId()` using exported `MODEL_ID` constants (such as `WristVerticalAdvantageToElbowModel.MODEL_ID`) and looks up parameters by exported parameter ID constants (`WristVerticalAdvantageToElbowModel.PARAM_LAMBDA`).
3. **Generic Throttled Parameter Updates**:
   - `timeline.ts` implements `onParameterSliderChange(paramId, event)`, `onParameterSliderCommit()`, `onParameterInputChange(paramId, event)`, and `onResetParameterToEstimated(paramId)` generically over any `paramId`.
   - Continuous slider dragging updates `autoSegmentationService.setParameter(...)` immediately for responsive UI feedback while coalescing expensive `recalculateWithParameters(...)` runs to at most once per `requestAnimationFrame`.
   - Slider release (`(change)` -> `onParameterSliderCommit()`) flushes any pending `rAF` recalculation immediately, and `ngOnDestroy()` cancels pending frames cleanly.

For full architectural rules on adding new segmentation models and preserving the single source of truth, see [Video Auto-Segmentation Service README](../../../../services/video-auto-segmentation/README.md).
