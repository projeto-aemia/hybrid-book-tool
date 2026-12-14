import { Service, inject, signal, computed, DestroyRef } from '@angular/core';
import { LandmarkExtractionService } from '../landmark-extraction/landmark-extraction';
import { VideoSegmentationService } from '../video-segmentation/video-segmentation';
import { UndoRedoService } from '../undo/undo-redo';
import { MediaFiles, type MediaFileId } from '../media-files/media-files';
import { AutoSegmentVideoCommand } from '../undo/commands/video-segmentation-commands';
import {
  type ModelParameterDefinition,
  type ModelParameterValue,
  type VideoAutoSegmentationEstimatedParameters,
  type VideoAutoSegmentationModel,
  type VideoAutoSegmentationParameterValues,
  type VideoAutoSegmentationResult,
} from './video-auto-segmentation-model.interface';
import {
  buildDefaultParameterValues,
  normalizeEstimatedParameters,
  normalizeParameterMap,
  normalizeParameterValue,
} from './model-parameter-utils';
import { WristVerticalAdvantageToElbowModel } from './models/wrist-vertical-advantage-to-elbow-model';
import { type LandmarkExtractionProgress } from '../landmark-extraction/landmark-data.interface';

/**
 * Service orchestrating automatic video segmentation workflows across modular algorithms.
 * Remains strictly model-agnostic by delegating parameter schemas, defaults, bounds, and estimation
 * to the active {@link VideoAutoSegmentationModel}.
 */
@Service()
export class VideoAutoSegmentationService {
  private readonly landmarkExtractionService = inject(LandmarkExtractionService);
  private readonly videoSegmentationService = inject(VideoSegmentationService);
  private readonly undoRedoService = inject(UndoRedoService);
  private readonly mediaFilesService = inject(MediaFiles);
  private readonly destroyRef = inject(DestroyRef, { optional: true });

  public readonly models = signal<VideoAutoSegmentationModel[]>([new WristVerticalAdvantageToElbowModel()]);
  public readonly selectedModelId = signal<string>(this.models()[0].id);

  public readonly selectedModel = computed<VideoAutoSegmentationModel>(() => {
    const list = this.models();
    const targetId = this.selectedModelId();
    return list.find((m) => m.id === targetId) ?? list[0];
  });

  public readonly selectedModelParameters = computed<readonly ModelParameterDefinition[]>(() => {
    return this.selectedModel().parameters;
  });

  public readonly parameterValues = signal<VideoAutoSegmentationParameterValues>(
    buildDefaultParameterValues(this.selectedModel().parameters),
  );

  public readonly estimatedParameters = signal<VideoAutoSegmentationEstimatedParameters>({});
  public readonly manuallyModifiedParameters = signal<ReadonlySet<string>>(new Set());
  public readonly isProcessing = signal<boolean>(false);
  public readonly currentProgress = signal<LandmarkExtractionProgress | null>(null);
  public readonly activeMediaFileId = signal<MediaFileId | null>(null);
  public readonly statusMessage = signal<string>('');

  private readonly fileEstimatedParameters = new Map<string, VideoAutoSegmentationEstimatedParameters>();
  private lastSyncedMediaFileId: MediaFileId | null = null;

  public readonly progressPercentage = computed<number>(() => {
    return this.currentProgress()?.progressPercentage ?? 0;
  });

  public readonly currentFrame = computed<number>(() => {
    return this.currentProgress()?.currentFrame ?? 0;
  });

  public readonly totalFrames = computed<number>(() => {
    return this.currentProgress()?.totalFrames ?? 0;
  });

  private activeAbortController: AbortController | null = null;

  constructor() {
    this.destroyRef?.onDestroy(() => {
      this.cancel();
    });
  }

  /**
   * Registers an additional auto-segmentation algorithm or heuristic model.
   *
   * @param model The auto-segmentation model to register.
   */
  public registerModel(model: VideoAutoSegmentationModel): void {
    this.models.update((list) => {
      const filtered = list.filter((m) => m.id !== model.id);
      return [...filtered, model];
    });

    if (model.id === this.selectedModelId()) {
      this.parameterValues.set(buildDefaultParameterValues(model.parameters));
      this.manuallyModifiedParameters.set(new Set());
      this.syncActiveMediaFile(this.lastSyncedMediaFileId);
    }
  }

  /**
   * Selects the active auto-segmentation algorithm model by ID, resets parameter values to the new
   * model's declared defaults, and synchronizes estimations for the active media file.
   *
   * @param modelId The ID of the model to select.
   */
  public selectModel(modelId: string): void {
    const targetModel = this.models().find((m) => m.id === modelId);
    if (!targetModel) {
      return;
    }

    this.selectedModelId.set(modelId);
    this.parameterValues.set(buildDefaultParameterValues(targetModel.parameters));
    this.manuallyModifiedParameters.set(new Set());
    this.syncActiveMediaFile(this.lastSyncedMediaFileId);
  }

  /**
   * Retrieves the parameter metadata definition for the given parameter ID on the currently selected model.
   *
   * @param paramId Parameter identifier declared by the active model.
   * @returns The matching {@link ModelParameterDefinition}, or `undefined` if not declared by the active model.
   */
  public getParameterDefinition(paramId: string): ModelParameterDefinition | undefined {
    return this.selectedModelParameters().find((p) => p.id === paramId);
  }

  /**
   * Updates a parameter value on the active model, normalizing it strictly against the model's
   * declared {@link ModelParameterDefinition}.
   *
   * @param paramId Parameter identifier declared by the active model.
   * @param value The desired parameter value.
   * @param options Configuration options specifying whether this change was manually initiated by the user.
   */
  public setParameter(
    paramId: string,
    value: ModelParameterValue,
    options?: { isManual?: boolean },
  ): void {
    const model = this.selectedModel();
    const def = model.parameters.find((p) => p.id === paramId);
    if (!def) {
      return;
    }

    const baseNormalized = normalizeParameterValue(def, value);
    const normalized = typeof model.normalizeParameter === 'function'
      ? model.normalizeParameter(paramId, baseNormalized)
      : baseNormalized;

    this.parameterValues.update((prev) => ({
      ...prev,
      [paramId]: normalized,
    }));

    if (options?.isManual !== false) {
      this.manuallyModifiedParameters.update((prev) => {
        if (prev.has(paramId)) {
          return prev;
        }
        const next = new Set(prev);
        next.add(paramId);
        return next;
      });
    }
  }

  /**
   * Resets a specific parameter back to the automatically estimated value for the active media file and model.
   *
   * @param paramId Parameter identifier declared by the active model.
   */
  public resetParameterToEstimated(paramId: string): void {
    const est = this.estimatedParameters()[paramId];
    if (est === undefined) {
      return;
    }

    this.manuallyModifiedParameters.update((prev) => {
      if (!prev.has(paramId)) {
        return prev;
      }
      const next = new Set(prev);
      next.delete(paramId);
      return next;
    });
    this.setParameter(paramId, est, { isManual: false });
  }

  /**
   * Retrieves or computes normalized estimated parameter values for the specified media file and
   * currently selected model if landmarks are cached.
   *
   * @param mediaFileId Target media file ID.
   * @returns Normalized estimated parameters or `null` if landmarks are not cached or estimation is unsupported.
   */
  public getEstimatedParametersForFile(
    mediaFileId: MediaFileId,
  ): VideoAutoSegmentationEstimatedParameters | null {
    const model = this.selectedModel();
    const cacheKey = this.buildEstimationCacheKey(mediaFileId, model.id);
    if (this.fileEstimatedParameters.has(cacheKey)) {
      return this.fileEstimatedParameters.get(cacheKey)!;
    }

    const landmarksData = this.landmarkExtractionService.getCachedLandmarks(mediaFileId);
    if (!landmarksData) {
      return null;
    }

    if (typeof model.estimateParameters === 'function') {
      const rawEstimated = model.estimateParameters({
        landmarks: landmarksData.landmarks,
        framerate: landmarksData.framerate,
        duration: landmarksData.duration,
      });
      const normalized = normalizeEstimatedParameters(model, rawEstimated);
      this.fileEstimatedParameters.set(cacheKey, normalized);
      return normalized;
    }

    return null;
  }

  /**
   * Synchronizes estimated and non-manually-modified parameter signals with the currently active media file.
   *
   * @param mediaFileId Current active media file ID.
   */
  public syncActiveMediaFile(mediaFileId: MediaFileId | null): void {
    this.lastSyncedMediaFileId = mediaFileId;
    if (!mediaFileId) {
      this.estimatedParameters.set({});
      return;
    }

    const est = this.getEstimatedParametersForFile(mediaFileId) ?? {};
    this.estimatedParameters.set(est);

    const manualSet = this.manuallyModifiedParameters();
    for (const [paramId, val] of Object.entries(est)) {
      if (val !== undefined && !manualSet.has(paramId)) {
        this.setParameter(paramId, val, { isManual: false });
      }
    }
  }

  /**
   * Checks whether pose landmarks are cached in memory for the given media file.
   *
   * @param mediaFileId The ID of the media file.
   * @returns True if landmarks are already extracted and cached.
   */
  public hasCachedLandmarks(mediaFileId: MediaFileId): boolean {
    return this.landmarkExtractionService.hasCachedLandmarks(mediaFileId);
  }

  /**
   * Executes the automatic segmentation process for the specified media file.
   * Extracts landmarks if not cached, evaluates the parameter estimation heuristic, applies the main
   * segmentation model, updates timeline cuts, and records an undoable command in the Undo/Redo history.
   *
   * @param mediaFileId The media file to segment.
   * @param options Optional configuration including forcing re-extraction of landmarks.
   * @throws {Error} If no media file matches `mediaFileId`.
   */
  public async runAutoSegmentation(
    mediaFileId: MediaFileId,
    options?: { forceReextract?: boolean },
  ): Promise<void> {
    if (this.isProcessing()) {
      return;
    }

    const mediaFiles = this.mediaFilesService.mediaFiles();
    const mediaFile = mediaFiles.find((f) => f.id === mediaFileId);
    if (!mediaFile) {
      throw new Error(`Media file with ID ${mediaFileId} not found.`);
    }

    const abortController = new AbortController();
    this.activeAbortController = abortController;
    this.activeMediaFileId.set(mediaFileId);
    this.isProcessing.set(true);
    this.statusMessage.set('Iniciando extração de marcos corporais...');

    try {
      const landmarksData = await this.landmarkExtractionService.extractLandmarks(mediaFile, {
        forceReextract: options?.forceReextract,
        abortSignal: abortController.signal,
        onProgress: (progress) => {
          this.currentProgress.set(progress);
          if (progress.phase === 'initializing') {
            this.statusMessage.set('Inicializando modelos e decodificador...');
          } else if (progress.phase === 'detecting') {
            const { progressPercentage: pct, currentFrame: cur, totalFrames: tot } = progress;
            this.statusMessage.set(
              `Extraindo marcos corporais: ${pct}% (${cur}/${tot} frames)`,
            );
          } else if (progress.phase === 'completed') {
            this.statusMessage.set('Extração de marcos concluída. Processando heurística...');
          }
        },
      });

      if (options?.forceReextract) {
        this.manuallyModifiedParameters.set(new Set());
        this.clearEstimatedParametersForFile(mediaFileId);
      }

      const model = this.selectedModel();

      // Run parameter estimation heuristic if supported by the model
      if (typeof model.estimateParameters === 'function') {
        const rawEstimated = model.estimateParameters({
          landmarks: landmarksData.landmarks,
          framerate: landmarksData.framerate,
          duration: landmarksData.duration,
        });
        const normalizedEst = normalizeEstimatedParameters(model, rawEstimated);
        this.fileEstimatedParameters.set(
          this.buildEstimationCacheKey(mediaFileId, model.id),
          normalizedEst,
        );
        this.estimatedParameters.set(normalizedEst);

        // Apply estimated values for parameters not manually overridden by the user
        const manualSet = this.manuallyModifiedParameters();
        for (const [paramId, val] of Object.entries(normalizedEst)) {
          if (val !== undefined && !manualSet.has(paramId)) {
            this.setParameter(paramId, val, { isManual: false });
          }
        }
      }

      const effectiveParameters = normalizeParameterMap(model, this.parameterValues());
      const result: VideoAutoSegmentationResult = model.segment({
        landmarks: landmarksData.landmarks,
        framerate: landmarksData.framerate,
        duration: landmarksData.duration,
        parameters: effectiveParameters,
      });

      const applied = this.videoSegmentationService.applyAutoSegments(mediaFileId, result.segments);
      const afterSegments = this.videoSegmentationService.segments();
      const afterOrder = this.videoSegmentationService.correlationOrder();

      const command = new AutoSegmentVideoCommand(
        applied.beforeSegments,
        applied.beforeCorrelationOrder,
        afterSegments,
        afterOrder,
        mediaFileId,
        this.videoSegmentationService,
      );
      this.undoRedoService.execute(command);

      this.statusMessage.set(
        `Segmentação automática concluída com sucesso: ${result.segments.length} segmentos gerados.`,
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        this.statusMessage.set('Segmentação automática cancelada.');
      } else {
        const message = error instanceof Error ? error.message : 'Erro desconhecido.';
        this.statusMessage.set(`Falha na segmentação automática: ${message}`);
        throw error;
      }
    } finally {
      this.isProcessing.set(false);
      this.activeAbortController = null;
    }
  }

  /**
   * Recalculates segment boundaries in real-time when one or more model parameters change,
   * provided landmark data is already cached.
   *
   * @param mediaFileId The media file ID to re-segment.
   * @param updates Optional partial parameter updates to apply before running segmentation.
   * @param options Configuration options specifying whether updates were manually initiated by the user.
   */
  public recalculateWithParameters(
    mediaFileId: MediaFileId,
    updates?: Partial<VideoAutoSegmentationParameterValues>,
    options?: { isManual?: boolean },
  ): void {
    if (updates) {
      for (const [paramId, val] of Object.entries(updates)) {
        if (val !== undefined) {
          this.setParameter(paramId, val, options);
        }
      }
    }

    const landmarksData = this.landmarkExtractionService.getCachedLandmarks(mediaFileId);
    if (!landmarksData) {
      return;
    }

    const model = this.selectedModel();
    const effectiveParameters = normalizeParameterMap(model, this.parameterValues());
    const result: VideoAutoSegmentationResult = model.segment({
      landmarks: landmarksData.landmarks,
      framerate: landmarksData.framerate,
      duration: landmarksData.duration,
      parameters: effectiveParameters,
    });

    const applied = this.videoSegmentationService.applyAutoSegments(mediaFileId, result.segments);
    const afterSegments = this.videoSegmentationService.segments();
    const afterOrder = this.videoSegmentationService.correlationOrder();

    const command = new AutoSegmentVideoCommand(
      applied.beforeSegments,
      applied.beforeCorrelationOrder,
      afterSegments,
      afterOrder,
      mediaFileId,
      this.videoSegmentationService,
    );
    this.undoRedoService.execute(command);
  }

  /**
   * Cancels the active landmark extraction or segmentation operation.
   */
  public cancel(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    this.landmarkExtractionService.cancelActiveExtraction();
    this.isProcessing.set(false);
    this.statusMessage.set('Operação cancelada pelo usuário.');
  }

  private buildEstimationCacheKey(mediaFileId: MediaFileId, modelId: string): string {
    return `${mediaFileId}::${modelId}`;
  }

  private clearEstimatedParametersForFile(mediaFileId: MediaFileId): void {
    const prefix = `${mediaFileId}::`;
    for (const key of this.fileEstimatedParameters.keys()) {
      if (key.startsWith(prefix)) {
        this.fileEstimatedParameters.delete(key);
      }
    }
  }
}
