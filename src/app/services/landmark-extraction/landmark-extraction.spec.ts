import { TestBed } from '@angular/core/testing';
import { PLATFORM_ID } from '@angular/core';
import * as mediabunny from 'mediabunny';
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { LandmarkExtractionService } from './landmark-extraction';
import { type MediaFile, type MediaFileId } from '../media-files/media-files';

describe('LandmarkExtractionService', () => {
  let service: LandmarkExtractionService;

  const sampleFile: MediaFile = {
    id: 'test-media-1' as MediaFileId,
    file: new File([new Uint8Array([0, 1, 2, 3])], 'sample.mp4', { type: 'video/mp4' }),
    name: 'sample.mp4',
    url: 'blob:sample',
    thumbnail: null,
  };

  const sampleFileTwo: MediaFile = {
    id: 'test-media-2' as MediaFileId,
    file: new File([new Uint8Array([4, 5, 6, 7])], 'sample-2.mp4', { type: 'video/mp4' }),
    name: 'sample-2.mp4',
    url: 'blob:sample-2',
    thumbnail: null,
  };

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        LandmarkExtractionService,
        { provide: PLATFORM_ID, useValue: 'browser' },
      ],
    });

    service = TestBed.inject(LandmarkExtractionService);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * Stubs Mediabunny track decoding and canvas iteration for a fixed duration in seconds.
   */
  function mockMediabunnyVideo(durationSeconds: number): void {
    const mockTrack = Object.assign(Object.create(mediabunny.InputVideoTrack.prototype), {
      canDecode: vi.fn().mockResolvedValue(true),
      getFirstTimestamp: vi.fn().mockResolvedValue(0),
      computeDuration: vi.fn().mockResolvedValue(durationSeconds),
      getDisplayWidth: vi.fn().mockResolvedValue(640),
      getDisplayHeight: vi.fn().mockResolvedValue(360),
    });

    vi.spyOn(mediabunny.Input.prototype, 'getPrimaryVideoTrack')
      .mockResolvedValue(mockTrack as unknown as mediabunny.InputVideoTrack);
    vi.spyOn(mediabunny.Input.prototype, 'dispose').mockImplementation(() => undefined);

    const canvas = document.createElement('canvas');
    vi.spyOn(mediabunny.CanvasSink.prototype, 'canvasesAtTimestamps').mockImplementation(
      async function* (timestamps: mediabunny.AnyIterable<number>) {
        for await (const timestamp of timestamps) {
          yield { canvas, timestamp, duration: 0.2 } as unknown as mediabunny.WrappedCanvas;
        }
      },
    );
  }

  /**
   * Creates a stateful mock PoseLandmarker that enforces MediaPipe's strictly monotonic timestamp contract.
   */
  function createMonotonicPoseLandmarkerMock(): {
    instance: PoseLandmarker,
    closeSpy: ReturnType<typeof vi.fn>,
    detectTimestamps: number[],
  } {
    let lastTimestampMs = -1;
    const detectTimestamps: number[] = [];
    const closeSpy = vi.fn();

    const instance = {
      detectForVideo: vi.fn((_canvas: HTMLCanvasElement, timestampMs: number) => {
        if (timestampMs <= lastTimestampMs) {
          throw new Error(
            `Packet timestamp mismatch: expected > ${lastTimestampMs}, received ${timestampMs}`,
          );
        }
        lastTimestampMs = timestampMs;
        detectTimestamps.push(timestampMs);
        return {
          landmarks: [[{ x: 0.5, y: 0.4, z: 0, visibility: 0.99 }]],
          worldLandmarks: [],
        };
      }),
      close: closeSpy,
    } as unknown as PoseLandmarker;

    return { instance, closeSpy, detectTimestamps };
  }

  it('should be created', () => {
    expect(service).toBeTruthy();
  });

  it('should report false for hasCachedLandmarks initially', () => {
    expect(service.hasCachedLandmarks(sampleFile.id)).toBe(false);
    expect(service.getCachedLandmarks(sampleFile.id)).toBeUndefined();
  });

  it('should allow clearing cached landmarks for specific file or all files', () => {
    service.clearCache(sampleFile.id);
    service.clearCache();
    expect(service.hasCachedLandmarks(sampleFile.id)).toBe(false);
  });

  it('should cancel active extraction when cancelActiveExtraction is called', () => {
    expect(() => {
      service.cancelActiveExtraction();
    }).not.toThrow();
  });

  it('should throw an error when running in SSR / non-browser platform', async () => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        LandmarkExtractionService,
        { provide: PLATFORM_ID, useValue: 'server' },
      ],
    });

    const serverService = TestBed.inject(LandmarkExtractionService);
    await expect(serverService.extractLandmarks(sampleFile)).rejects.toThrow(
      'Landmark extraction can only be performed in a browser environment.',
    );
  });

  it('should create and close a fresh PoseLandmarker per video to avoid timestamp mismatch', async () => {
    mockMediabunnyVideo(0.4);
    const createdLandmarkers: ReturnType<typeof createMonotonicPoseLandmarkerMock>[] = [];

    const forVisionTasksSpy = vi.spyOn(FilesetResolver, 'forVisionTasks')
      .mockResolvedValue({} as Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>);
    const createFromOptionsSpy = vi.spyOn(PoseLandmarker, 'createFromOptions').mockImplementation(async () => {
      const mock = createMonotonicPoseLandmarkerMock();
      createdLandmarkers.push(mock);
      return mock.instance;
    });

    const resultOne = await service.extractLandmarks(sampleFile);
    const resultTwo = await service.extractLandmarks(sampleFileTwo);

    expect(forVisionTasksSpy).toHaveBeenCalledTimes(1);
    expect(createFromOptionsSpy).toHaveBeenCalledTimes(2);
    expect(createdLandmarkers).toHaveLength(2);

    expect(createdLandmarkers[0].detectTimestamps).toEqual([0, 200, 400]);
    expect(createdLandmarkers[1].detectTimestamps).toEqual([0, 200, 400]);
    expect(createdLandmarkers[0].closeSpy).toHaveBeenCalledTimes(1);
    expect(createdLandmarkers[1].closeSpy).toHaveBeenCalledTimes(1);

    expect(resultOne.landmarks).toHaveLength(3);
    expect(resultOne.landmarks.every((frame) => frame !== null)).toBe(true);
    expect(resultTwo.landmarks).toHaveLength(3);
    expect(resultTwo.landmarks.every((frame) => frame !== null)).toBe(true);
  });

  it('should create a fresh PoseLandmarker when forceReextract is enabled on the same video', async () => {
    mockMediabunnyVideo(0.2);
    const createdLandmarkers: ReturnType<typeof createMonotonicPoseLandmarkerMock>[] = [];

    vi.spyOn(FilesetResolver, 'forVisionTasks')
      .mockResolvedValue({} as Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>);
    vi.spyOn(PoseLandmarker, 'createFromOptions').mockImplementation(async () => {
      const mock = createMonotonicPoseLandmarkerMock();
      createdLandmarkers.push(mock);
      return mock.instance;
    });

    await service.extractLandmarks(sampleFile);
    const reextracted = await service.extractLandmarks(sampleFile, { forceReextract: true });

    expect(createdLandmarkers).toHaveLength(2);
    expect(createdLandmarkers[0].closeSpy).toHaveBeenCalledTimes(1);
    expect(createdLandmarkers[1].closeSpy).toHaveBeenCalledTimes(1);
    expect(reextracted.landmarks).toHaveLength(2);
    expect(reextracted.landmarks.every((frame) => frame !== null)).toBe(true);
  });

  it('should close the owned PoseLandmarker if extraction is aborted mid-flight', async () => {
    mockMediabunnyVideo(0.6);
    const mock = createMonotonicPoseLandmarkerMock();

    vi.spyOn(FilesetResolver, 'forVisionTasks')
      .mockResolvedValue({} as Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>);
    vi.spyOn(PoseLandmarker, 'createFromOptions').mockResolvedValue(mock.instance);

    const abortController = new AbortController();
    await expect(service.extractLandmarks(sampleFile, {
      abortSignal: abortController.signal,
      onProgress: (progress) => {
        if (progress.currentFrame === 1) {
          abortController.abort();
        }
      },
    })).rejects.toThrow('Landmark extraction was cancelled.');

    expect(mock.closeSpy).toHaveBeenCalledTimes(1);
  });

  it('should reuse custom PoseLandmarker without closing it when set via setCustomPoseLandmarker', async () => {
    mockMediabunnyVideo(0.2);
    const closeSpy = vi.fn();
    const detectSpy = vi.fn().mockReturnValue({
      landmarks: [[{ x: 0.2, y: 0.3, z: 0, visibility: 0.9 }]],
      worldLandmarks: [],
    });
    const customLandmarker = {
      detectForVideo: detectSpy,
      close: closeSpy,
    } as unknown as PoseLandmarker;

    service.setCustomPoseLandmarker(customLandmarker);

    const result = await service.extractLandmarks(sampleFile);
    expect(detectSpy).toHaveBeenCalledTimes(2);
    expect(closeSpy).not.toHaveBeenCalled();
    expect(result.landmarks).toHaveLength(2);
  });
});
