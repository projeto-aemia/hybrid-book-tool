import { Service, inject, PLATFORM_ID, DestroyRef } from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Input, BlobSource, ALL_FORMATS, CanvasSink } from 'mediabunny';
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { MediaFiles, type MediaFile, type MediaFileId } from '../media-files/media-files';
import {
  type VideoLandmarksData,
  type FramePoseLandmarks,
  type LandmarkExtractionOptions,
} from './landmark-data.interface';

interface MockCanvasSink {
  getCanvas: (timestamp: number) => Promise<{ canvas: HTMLCanvasElement }>,
}

/**
 * Service responsible for decoding video frames via Mediabunny and extracting MediaPipe pose landmarks.
 */
@Service()
export class LandmarkExtractionService {
  private readonly platformId = inject(PLATFORM_ID);
  private readonly mediaFilesService = inject(MediaFiles, { optional: true });
  private readonly destroyRef = inject(DestroyRef, { optional: true });

  public static readonly DEFAULT_FPS = 5;
  public static readonly INFERENCE_FRAME_DIMENSION = 256;
  public static readonly WASM_LOCAL_URL = 'assets/mediapipe/tasks-vision/wasm';
  public static readonly LOCAL_MODEL_PATH = 'models/pose_landmarker_lite.task';

  private readonly landmarksCache = new Map<MediaFileId, VideoLandmarksData>();
  private activeAbortController: AbortController | null = null;
  private customPoseLandmarker: PoseLandmarker | null = null;
  private activePoseLandmarker: PoseLandmarker | null = null;
  private visionFilesetPromise: Promise<Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>> | null = null;
  private isDestroyed = false;

  constructor() {
    this.destroyRef?.onDestroy(() => {
      this.isDestroyed = true;
      this.cancelActiveExtraction();
      this.landmarksCache.clear();
      this.disposePoseLandmarker();
    });
  }

  /**
   * Sets a mock or custom PoseLandmarker instance, primarily used for automated unit testing.
   *
   * @param landmarker The custom landmarker instance, or null to reset.
   */
  public setCustomPoseLandmarker(landmarker: PoseLandmarker | null): void {
    this.disposePoseLandmarker();
    this.customPoseLandmarker = landmarker;
  }

  /**
   * Checks whether extracted landmark data is already cached for the given media file ID.
   *
   * @param mediaFileId The media file identifier.
   * @returns True if landmarks are cached in memory.
   */
  public hasCachedLandmarks(mediaFileId: MediaFileId): boolean {
    return this.landmarksCache.has(mediaFileId);
  }

  /**
   * Retrieves the cached landmark data for a media file, if available.
   *
   * @param mediaFileId The media file identifier.
   * @returns The cached VideoLandmarksData, or undefined if not cached.
   */
  public getCachedLandmarks(mediaFileId: MediaFileId): VideoLandmarksData | undefined {
    return this.landmarksCache.get(mediaFileId);
  }

  /**
   * Stores pre-extracted landmark data directly into the cache.
   * Useful when restoring project state or loading pre-computed data.
   *
   * @param data The video landmarks data to store.
   */
  public setCachedLandmarks(data: VideoLandmarksData): void {
    this.landmarksCache.set(data.mediaFileId, data);
  }

  /**
   * Clears cached landmarks for a specific media file or all files.
   *
   * @param mediaFileId Optional file ID to clear; if omitted, clears all cached landmarks.
   */
  public clearCache(mediaFileId?: MediaFileId): void {
    if (mediaFileId) {
      this.landmarksCache.delete(mediaFileId);
    } else {
      this.landmarksCache.clear();
    }
  }

  /**
   * Cancels any currently active landmark extraction operation.
   */
  public cancelActiveExtraction(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
  }

  /**
   * Extracts MediaPipe pose landmarks from a video file at the target framerate (defaults to 5 FPS).
   * Runs in non-blocking fashion by yielding to the event loop on each frame to maintain UI responsiveness.
   *
   * @param mediaFile The video media file to process.
   * @param options Configuration options including cancellation signal and progress listener.
   * @returns A promise resolving to the extracted VideoLandmarksData.
   * @throws If executed outside a browser environment or if video decoding fails.
   */
  public async extractLandmarks(
    mediaFile: MediaFile,
    options?: LandmarkExtractionOptions,
  ): Promise<VideoLandmarksData> {
    if (!isPlatformBrowser(this.platformId)) {
      throw new Error('Landmark extraction can only be performed in a browser environment.');
    }

    if (!options?.forceReextract && this.landmarksCache.has(mediaFile.id)) {
      const cached = this.landmarksCache.get(mediaFile.id)!;
      options?.onProgress?.({
        mediaFileId: mediaFile.id,
        currentFrame: cached.landmarks.length,
        totalFrames: cached.landmarks.length,
        progressPercentage: 100,
        phase: 'completed',
      });
      return cached;
    }

    const abortController = new AbortController();
    this.activeAbortController = abortController;

    const onExternalAbort = () => abortController.abort();
    if (options?.abortSignal) {
      options.abortSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const targetFps = options?.targetFps ?? LandmarkExtractionService.DEFAULT_FPS;
    const interval = 1 / targetFps;

    options?.onProgress?.({
      mediaFileId: mediaFile.id,
      currentFrame: 0,
      totalFrames: 0,
      progressPercentage: 0,
      phase: 'initializing',
    });

    const input = new Input({
      source: new BlobSource(mediaFile.file),
      formats: ALL_FORMATS,
    });
    let ownedLandmarker: PoseLandmarker | null = null;

    try {
      if (abortController.signal.aborted) {
        throw new DOMException('Landmark extraction was cancelled.', 'AbortError');
      }

      const videoTrack = await input.getPrimaryVideoTrack();
      if (!videoTrack) {
        throw new Error('No video track found in the media file.');
      }

      const canDecode = await videoTrack.canDecode();
      if (!canDecode) {
        throw new Error('Unable to decode video track.');
      }

      const firstTimestamp = (await videoTrack.getFirstTimestamp()) ?? 0;
      const lastTimestamp = (await videoTrack.computeDuration()) ?? 0;
      const duration = Math.max(0, lastTimestamp - firstTimestamp);

      const timestamps: number[] = [];
      for (let t = 0; t <= duration; t += interval) {
        timestamps.push(Math.round(t * 1000) / 1000);
      }
      if (timestamps.length === 0) {
        timestamps.push(0);
      }

      const totalFrames = timestamps.length;
      const clampedTimestamps = timestamps.map((t) => (duration > 0
        ? Math.min(lastTimestamp, Math.max(firstTimestamp, firstTimestamp + t))
        : firstTimestamp));

      const displayWidth = await videoTrack.getDisplayWidth();
      const displayHeight = await videoTrack.getDisplayHeight();
      const targetDimension = LandmarkExtractionService.INFERENCE_FRAME_DIMENSION;
      const width = displayWidth < displayHeight
        ? Math.max(32, Math.floor(targetDimension * displayWidth / displayHeight))
        : targetDimension;
      const height = displayHeight < displayWidth
        ? Math.max(32, Math.floor(targetDimension * displayHeight / displayWidth))
        : targetDimension;

      const sink = new CanvasSink(videoTrack, {
        width,
        height,
        fit: 'fill',
        poolSize: 1,
      });

      let landmarker: PoseLandmarker;
      if (this.customPoseLandmarker) {
        landmarker = this.customPoseLandmarker;
      } else {
        // MediaPipe PoseLandmarker in VIDEO mode requires strictly monotonically increasing timestamps per
        // CalculatorGraph. Creating a fresh instance per extraction resets the clock to 0 ms and isolates videos.
        this.disposePoseLandmarker();
        ownedLandmarker = await this.initPoseLandmarker();
        if (this.isDestroyed || abortController.signal.aborted) {
          throw new DOMException('Landmark extraction was cancelled.', 'AbortError');
        }
        this.activePoseLandmarker = ownedLandmarker;
        landmarker = ownedLandmarker;
      }

      if (abortController.signal.aborted) {
        throw new DOMException('Landmark extraction was cancelled.', 'AbortError');
      }

      options?.onProgress?.({
        mediaFileId: mediaFile.id,
        currentFrame: 0,
        totalFrames,
        progressPercentage: 0,
        phase: 'detecting',
      });

      const frameLandmarks: FramePoseLandmarks[] = [];
      let frameIndex = 0;
      let lastTimestampMs: number | null = null;

      const processFrame = async (canvas: HTMLCanvasElement | OffscreenCanvas | undefined): Promise<void> => {
        const targetTime = timestamps[frameIndex] ?? (frameIndex * interval);
        const rawTimestampMs = Math.max(frameIndex, Math.round(targetTime * 1000));
        const timestampMs = lastTimestampMs === null ? rawTimestampMs : Math.max(lastTimestampMs + 1, rawTimestampMs);
        lastTimestampMs = timestampMs;

        const landmarksForFrame = canvas
          ? this.detectFrameLandmarks(landmarker, canvas, timestampMs)
          : null;

        frameLandmarks.push(landmarksForFrame);
        frameIndex++;

        options?.onProgress?.({
          mediaFileId: mediaFile.id,
          currentFrame: frameIndex,
          totalFrames,
          progressPercentage: Math.min(100, Math.round((frameIndex / totalFrames) * 100)),
          phase: 'detecting',
        });

        // Non-blocking yield to event loop
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      };

      if (typeof sink.canvasesAtTimestamps === 'function') {
        for await (const wrappedCanvas of sink.canvasesAtTimestamps(clampedTimestamps)) {
          if (abortController.signal.aborted) {
            throw new DOMException('Landmark extraction was cancelled.', 'AbortError');
          }
          await processFrame(wrappedCanvas?.canvas);
        }
      } else if (typeof (sink as unknown as MockCanvasSink).getCanvas === 'function') {
        // Fallback for mock environments
        for (const clampedT of clampedTimestamps) {
          if (abortController.signal.aborted) {
            throw new DOMException('Landmark extraction was cancelled.', 'AbortError');
          }
          const mockSink = sink as unknown as MockCanvasSink;
          const wrappedCanvas = await mockSink.getCanvas(clampedT);
          await processFrame(wrappedCanvas?.canvas);
        }
      }

      const resultData: VideoLandmarksData = {
        mediaFileId: mediaFile.id,
        framerate: targetFps,
        duration,
        sampledTimestamps: timestamps,
        landmarks: frameLandmarks,
      };

      this.landmarksCache.set(mediaFile.id, resultData);

      options?.onProgress?.({
        mediaFileId: mediaFile.id,
        currentFrame: totalFrames,
        totalFrames,
        progressPercentage: 100,
        phase: 'completed',
      });

      return resultData;
    } finally {
      if (ownedLandmarker) {
        this.closePoseLandmarker(ownedLandmarker);
        if (this.activePoseLandmarker === ownedLandmarker) {
          this.activePoseLandmarker = null;
        }
      }
      input.dispose();
      if (options?.abortSignal) {
        options.abortSignal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }

  /**
   * Runs pose landmark detection on a single decoded frame canvas.
   *
   * @param landmarker The PoseLandmarker instance to invoke.
   * @param canvas The decoded frame canvas.
   * @param timestampMs Strictly monotonically increasing frame timestamp in milliseconds.
   * @returns Normalized pose landmarks for the detected person, or null if none detected or inference failed.
   */
  private detectFrameLandmarks(
    landmarker: PoseLandmarker,
    canvas: HTMLCanvasElement | OffscreenCanvas,
    timestampMs: number,
  ): FramePoseLandmarks {
    try {
      const result = landmarker.detectForVideo(canvas, timestampMs);
      if (result.landmarks && result.landmarks.length > 0) {
        return result.landmarks[0].map((lm) => ({
          x: lm.x,
          y: lm.y,
          z: lm.z,
          visibility: lm.visibility,
        }));
      }
    } catch (_e) {
      // Frame inference error: mark frame landmarks as null
    }
    return null;
  }

  /**
   * Loads and caches the MediaPipe WASM fileset configuration.
   *
   * @returns A promise resolving to the loaded WASM fileset.
   */
  private async getVisionFileset(): Promise<Awaited<ReturnType<typeof FilesetResolver.forVisionTasks>>> {
    if (!this.visionFilesetPromise) {
      this.visionFilesetPromise = FilesetResolver.forVisionTasks(LandmarkExtractionService.WASM_LOCAL_URL)
        .catch((error) => {
          this.visionFilesetPromise = null;
          throw error;
        });
    }
    return this.visionFilesetPromise;
  }

  /**
   * Instantiates a fresh PoseLandmarker task with WASM assets and model paths.
   *
   * @returns The created PoseLandmarker instance.
   */
  private async initPoseLandmarker(): Promise<PoseLandmarker> {
    const vision = await this.getVisionFileset();

    // Try GPU delegate first, fallback to CPU delegate
    try {
      return await PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: LandmarkExtractionService.LOCAL_MODEL_PATH,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
    } catch (_gpuError) {
      // Fallback with CPU delegate
      return await PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: LandmarkExtractionService.LOCAL_MODEL_PATH,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.5,
        minPosePresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
    }
  }

  /**
   * Closes a PoseLandmarker task instance while ignoring teardown errors.
   *
   * @param landmarker The PoseLandmarker instance to close.
   */
  private closePoseLandmarker(landmarker: PoseLandmarker): void {
    try {
      landmarker.close?.();
    } catch (_e) {
      // Ignore close errors during tear down
    }
  }

  /**
   * Cleans up the currently active PoseLandmarker task instance.
   */
  private disposePoseLandmarker(): void {
    if (this.activePoseLandmarker) {
      this.closePoseLandmarker(this.activePoseLandmarker);
      this.activePoseLandmarker = null;
    }
  }
}
