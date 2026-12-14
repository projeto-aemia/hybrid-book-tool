import { TestBed } from '@angular/core/testing';
import { VideoAutoSegmentationService } from './video-auto-segmentation';
import { LandmarkExtractionService } from '../landmark-extraction/landmark-extraction';
import { VideoSegmentationService, type VideoSegment } from '../video-segmentation/video-segmentation';
import { UndoRedoService } from '../undo/undo-redo';
import { MediaFiles, type MediaFile, type MediaFileId } from '../media-files/media-files';
import { signal } from '@angular/core';
import {
  type ModelParameterDefinition,
  type VideoAutoSegmentationModel,
  type VideoAutoSegmentationResult,
} from './video-auto-segmentation-model.interface';
import { WristVerticalAdvantageToElbowModel } from './models/wrist-vertical-advantage-to-elbow-model';
import { type VideoLandmarksData } from '../landmark-extraction/landmark-data.interface';

describe('VideoAutoSegmentationService', () => {
  let service: VideoAutoSegmentationService;
  let mockLandmarkExtraction: {
    extractLandmarks: ReturnType<typeof vi.fn>,
    hasCachedLandmarks: ReturnType<typeof vi.fn>,
    getCachedLandmarks: ReturnType<typeof vi.fn>,
    cancelActiveExtraction: ReturnType<typeof vi.fn>,
  };
  let mockVideoSegmentation: {
    applyAutoSegments: ReturnType<typeof vi.fn>,
    segments: ReturnType<typeof signal<VideoSegment[]>>,
    correlationOrder: ReturnType<typeof signal<readonly string[]>>,
  };
  let mockUndoRedo: {
    execute: ReturnType<typeof vi.fn>,
  };
  let mockMediaFiles: {
    mediaFiles: ReturnType<typeof signal<MediaFile[]>>,
  };

  const sampleFile: MediaFile = {
    id: 'media-file-1' as MediaFileId,
    file: new File([], 'video.mp4'),
    name: 'video.mp4',
    url: 'blob:video',
    thumbnail: null,
  };

  const dummyLandmarksData: VideoLandmarksData = {
    mediaFileId: sampleFile.id,
    duration: 10,
    framerate: 5,
    sampledTimestamps: [0, 0.2, 0.4],
    landmarks: [],
  };

  const lambdaParamDef: ModelParameterDefinition = {
    id: 'lambda',
    name: 'Lambda',
    type: 'number',
    defaultValue: 1.0,
    min: 0.0,
    max: 2.0,
    step: 0.05,
  };

  beforeEach(() => {
    mockLandmarkExtraction = {
      extractLandmarks: vi.fn().mockResolvedValue(dummyLandmarksData),
      hasCachedLandmarks: vi.fn().mockReturnValue(false),
      getCachedLandmarks: vi.fn().mockReturnValue(null),
      cancelActiveExtraction: vi.fn(),
    };

    mockVideoSegmentation = {
      applyAutoSegments: vi.fn().mockReturnValue({
        beforeSegments: [],
        beforeCorrelationOrder: [],
      }),
      segments: signal<VideoSegment[]>([]),
      correlationOrder: signal<readonly string[]>([]),
    };

    mockUndoRedo = {
      execute: vi.fn(),
    };

    mockMediaFiles = {
      mediaFiles: signal<MediaFile[]>([sampleFile]),
    };

    TestBed.configureTestingModule({
      providers: [
        VideoAutoSegmentationService,
        { provide: LandmarkExtractionService, useValue: mockLandmarkExtraction },
        { provide: VideoSegmentationService, useValue: mockVideoSegmentation },
        { provide: UndoRedoService, useValue: mockUndoRedo },
        { provide: MediaFiles, useValue: mockMediaFiles },
      ],
    });

    service = TestBed.inject(VideoAutoSegmentationService);
  });

  it('should be created with default model and parameter values derived from the active model', () => {
    expect(service).toBeTruthy();
    expect(service.selectedModelId()).toBe(WristVerticalAdvantageToElbowModel.MODEL_ID);
    expect(service.selectedModelParameters()).toEqual([WristVerticalAdvantageToElbowModel.LAMBDA_PARAMETER]);
    expect(service.parameterValues()).toEqual({
      [WristVerticalAdvantageToElbowModel.PARAM_LAMBDA]:
        WristVerticalAdvantageToElbowModel.LAMBDA_PARAMETER.defaultValue,
    });
    expect(service.isProcessing()).toBe(false);
  });

  it('should clamp and round parameters dynamically using the active model parameter definitions', () => {
    const customModel: VideoAutoSegmentationModel = {
      id: 'custom-bounds-model',
      name: 'Custom Bounds Model',
      description: 'Model with custom bounds and step precision',
      parameters: [
        {
          id: 'windowSize',
          name: 'Window Size',
          type: 'number',
          defaultValue: 2.5,
          min: -5.0,
          max: 10.0,
          step: 0.25,
        },
      ],
      segment: vi.fn().mockReturnValue({ activeRegions: [], segments: [] }),
    };

    service.registerModel(customModel);
    service.selectModel('custom-bounds-model');

    expect(service.parameterValues()['windowSize']).toBe(2.5);

    service.setParameter('windowSize', 15.0);
    expect(service.parameterValues()['windowSize']).toBe(10.0);

    service.setParameter('windowSize', -10.0);
    expect(service.parameterValues()['windowSize']).toBe(-5.0);

    service.setParameter('windowSize', 3.456);
    expect(service.parameterValues()['windowSize']).toBe(3.46);
    expect(service.manuallyModifiedParameters().has('windowSize')).toBe(true);
  });

  it('should register and switch to custom models and reset parameters to the selected model defaults', () => {
    const customModel: VideoAutoSegmentationModel = {
      id: 'custom-model',
      name: 'Custom Heuristic Model',
      description: 'Model for testing registration',
      parameters: [
        {
          id: 'sensitivity',
          name: 'Sensitivity',
          type: 'number',
          defaultValue: 0.5,
          min: 0.1,
          max: 1.0,
          step: 0.1,
        },
      ],
      segment: vi.fn().mockReturnValue({
        activeRegions: [[1, 3]],
        segments: [{ startTime: 1, endTime: 3 }],
      } as VideoAutoSegmentationResult),
    };

    service.registerModel(customModel);
    expect(service.models().some((m) => m.id === 'custom-model')).toBe(true);

    service.selectModel('custom-model');
    expect(service.selectedModelId()).toBe('custom-model');
    expect(service.selectedModel().id).toBe('custom-model');
    expect(service.parameterValues()).toEqual({ sensitivity: 0.5 });
  });

  it('should run auto-segmentation, apply cuts, and record undo command', async () => {
    await service.runAutoSegmentation(sampleFile.id);

    expect(mockLandmarkExtraction.extractLandmarks).toHaveBeenCalledWith(
      sampleFile,
      expect.objectContaining({
        forceReextract: undefined,
      }),
    );
    expect(mockVideoSegmentation.applyAutoSegments).toHaveBeenCalled();
    expect(mockUndoRedo.execute).toHaveBeenCalled();
    expect(service.isProcessing()).toBe(false);
  });

  it('should throw an error when attempting auto-segmentation on non-existent media file', async () => {
    await expect(service.runAutoSegmentation('non-existent' as MediaFileId)).rejects.toThrow(
      'Media file with ID non-existent not found.',
    );
  });

  it('should recalculate segments in real time when landmarks are cached and parameters change', () => {
    mockLandmarkExtraction.getCachedLandmarks.mockReturnValue(dummyLandmarksData);

    service.recalculateWithParameters(sampleFile.id, { lambda: 1.4 });

    expect(service.parameterValues()['lambda']).toBe(1.4);
    expect(mockVideoSegmentation.applyAutoSegments).toHaveBeenCalled();
    expect(mockUndoRedo.execute).toHaveBeenCalled();
  });

  it('should cancel active processing when cancel() is invoked', () => {
    service.cancel();
    expect(mockLandmarkExtraction.cancelActiveExtraction).toHaveBeenCalled();
    expect(service.isProcessing()).toBe(false);
  });

  it('should run parameter estimation after landmark extraction and default to estimated values', async () => {
    const customEstimatingModel: VideoAutoSegmentationModel = {
      id: 'estimating-model',
      name: 'Estimating Model',
      description: 'Model for testing parameter estimation',
      parameters: [lambdaParamDef],
      estimateParameters: vi.fn().mockReturnValue({ lambda: 0.72 }),
      segment: vi.fn().mockReturnValue({
        activeRegions: [[0, 5]],
        segments: [{ startTime: 0, endTime: 1 }],
      } as VideoAutoSegmentationResult),
    };

    service.registerModel(customEstimatingModel);
    service.selectModel('estimating-model');

    await service.runAutoSegmentation(sampleFile.id);

    expect(customEstimatingModel.estimateParameters).toHaveBeenCalledWith(
      expect.objectContaining({
        landmarks: dummyLandmarksData.landmarks,
        framerate: dummyLandmarksData.framerate,
        duration: dummyLandmarksData.duration,
      }),
    );
    expect(service.estimatedParameters()['lambda']).toBe(0.72);
    expect(service.parameterValues()['lambda']).toBe(0.72);
    expect(customEstimatingModel.segment).toHaveBeenCalledWith(
      expect.objectContaining({
        parameters: { lambda: 0.72 },
      }),
    );
  });

  it('should preserve manually modified parameters and reset on request', async () => {
    const customEstimatingModel: VideoAutoSegmentationModel = {
      id: 'estimating-model-2',
      name: 'Estimating Model 2',
      description: 'Model for testing manual override',
      parameters: [lambdaParamDef],
      estimateParameters: vi.fn().mockReturnValue({ lambda: 0.65 }),
      segment: vi.fn().mockReturnValue({
        activeRegions: [],
        segments: [],
      } as VideoAutoSegmentationResult),
    };

    service.registerModel(customEstimatingModel);
    service.selectModel('estimating-model-2');

    service.setParameter('lambda', 1.35);
    expect(service.manuallyModifiedParameters().has('lambda')).toBe(true);

    await service.runAutoSegmentation(sampleFile.id);

    expect(service.estimatedParameters()['lambda']).toBe(0.65);
    expect(service.parameterValues()['lambda']).toBe(1.35);
    expect(customEstimatingModel.segment).toHaveBeenCalledWith(
      expect.objectContaining({
        parameters: { lambda: 1.35 },
      }),
    );

    service.resetParameterToEstimated('lambda');
    expect(service.parameterValues()['lambda']).toBe(0.65);
    expect(service.manuallyModifiedParameters().has('lambda')).toBe(false);
  });

  it('should isolate cached parameter estimations per model and sync when active media file changes', () => {
    mockLandmarkExtraction.getCachedLandmarks.mockReturnValue(dummyLandmarksData);

    const modelA: VideoAutoSegmentationModel = {
      id: 'model-a',
      name: 'Model A',
      description: 'First model',
      parameters: [lambdaParamDef],
      estimateParameters: vi.fn().mockReturnValue({ lambda: 0.8 }),
      segment: vi.fn().mockReturnValue({ activeRegions: [], segments: [] }),
    };

    const modelB: VideoAutoSegmentationModel = {
      id: 'model-b',
      name: 'Model B',
      description: 'Second model',
      parameters: [
        {
          id: 'threshold',
          name: 'Threshold',
          type: 'number',
          defaultValue: 3.0,
          min: 0.0,
          max: 5.0,
          step: 0.1,
        },
      ],
      estimateParameters: vi.fn().mockReturnValue({ threshold: 4.2 }),
      segment: vi.fn().mockReturnValue({ activeRegions: [], segments: [] }),
    };

    service.registerModel(modelA);
    service.registerModel(modelB);

    service.selectModel('model-a');
    service.syncActiveMediaFile(sampleFile.id);
    expect(service.estimatedParameters()).toEqual({ lambda: 0.8 });
    expect(service.parameterValues()).toEqual({ lambda: 0.8 });

    service.selectModel('model-b');
    expect(service.estimatedParameters()).toEqual({ threshold: 4.2 });
    expect(service.parameterValues()).toEqual({ threshold: 4.2 });
  });

  it('should invalidate cached estimates when forceReextract is true', async () => {
    const estimator = vi.fn()
      .mockReturnValueOnce({ lambda: 0.5 })
      .mockReturnValueOnce({ lambda: 1.2 });

    const model: VideoAutoSegmentationModel = {
      id: 'reextract-model',
      name: 'Reextract Model',
      description: 'Tests cache invalidation on forceReextract',
      parameters: [lambdaParamDef],
      estimateParameters: estimator,
      segment: vi.fn().mockReturnValue({ activeRegions: [], segments: [] }),
    };

    service.registerModel(model);
    service.selectModel('reextract-model');

    await service.runAutoSegmentation(sampleFile.id);
    expect(service.estimatedParameters()['lambda']).toBe(0.5);

    await service.runAutoSegmentation(sampleFile.id, { forceReextract: true });
    expect(estimator).toHaveBeenCalledTimes(2);
    expect(service.estimatedParameters()['lambda']).toBe(1.2);
  });
});
