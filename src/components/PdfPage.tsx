import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { Button, Spin, Typography, theme as antdTheme } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import type { RenderTask } from 'pdfjs-dist';
import * as pdfjsLib from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import type { PdfPageCacheManager } from '../utils/pdfPageCache';
import {
  PdfRenderCoordinator,
  RenderAbortedError,
  type PageLeaseHandle,
} from '../utils/pdfRenderCoordinator';
import type {
  EpubThemeId,
  PdfColorMode,
  PdfScanEnhanceMode,
} from '../stores/readerSettingsStore';
import type { PdfViewport } from '../types/pdf';
import { applyPdfEyeCareToCanvas } from '../utils/pdfImageProcessor';

const { Text } = Typography;

/** Maximum backing-store pixels per page canvas (~18 MB RGBA) to prevent OOM at 300-400% zoom */
const MAX_CANVAS_PIXELS = 4_500_000;

export type PdfPageRenderMode = 'render' | 'keep' | 'release';

interface EyeCareSignature {
  themeId: EpubThemeId;
  colorMode: PdfColorMode;
  scanEnhance: PdfScanEnhanceMode;
}

function sameEyeCare(a: EyeCareSignature | null, b: EyeCareSignature): boolean {
  if (!a) return false;
  return a.themeId === b.themeId && a.colorMode === b.colorMode && a.scanEnhance === b.scanEnhance;
}

function computeEffectivePixelRatio(cssWidth: number, cssHeight: number): number {
  const baseDpr = Math.min(window.devicePixelRatio || 1, 2);
  const rawPixels = Math.max(1, cssWidth) * Math.max(1, cssHeight) * baseDpr * baseDpr;
  if (rawPixels <= MAX_CANVAS_PIXELS) {
    return Math.round(baseDpr * 100) / 100;
  }
  const clamped = Math.max(0.75, baseDpr * Math.sqrt(MAX_CANVAS_PIXELS / rawPixels));
  return Math.round(clamped * 100) / 100;
}

function isCancellationError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof RenderAbortedError) return true;
  if ('name' in error) {
    const name = String(error.name);
    return (
      name === 'RenderingCancelledException' ||
      name === 'AbortException' ||
      name === 'RenderAbortedError'
    );
  }
  return false;
}

function releaseCanvasEl(canvas: HTMLCanvasElement | null): void {
  if (canvas && (canvas.width > 0 || canvas.height > 0)) {
    canvas.width = 0;
    canvas.height = 0;
  }
}

interface PdfPageProps {
  pageNumber: number;
  width: number;
  height: number;
  baseWidth: number;
  baseHeight: number;
  renderScale: number;
  isZooming: boolean;
  renderMode: PdfPageRenderMode;
  priority: number;
  isScrolling: boolean;
  coordinator: PdfRenderCoordinator | null;
  pageCache?: PdfPageCacheManager;
  themeId: EpubThemeId;
  pdfColorMode: PdfColorMode;
  pdfScanEnhance: PdfScanEnhanceMode;
  onViewportResolved?: (pageNumber: number, viewport: PdfViewport) => void;
  onRenderError?: (pageNumber: number, error: Error) => void;
  className?: string;
}

export const PdfPage: React.FC<PdfPageProps> = React.memo(({
  pageNumber,
  width,
  height,
  baseWidth,
  baseHeight,
  renderScale,
  isZooming,
  renderMode,
  priority,
  isScrolling,
  coordinator,
  pageCache,
  themeId,
  pdfColorMode,
  pdfScanEnhance,
  onViewportResolved,
  onRenderError,
  className,
}) => {
  const { t } = useTranslation();
  const { token } = antdTheme.useToken();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(true);
  const renderSeqRef = useRef(0);
  const renderedKeyRef = useRef<string | null>(null);
  const hasBitmapRef = useRef(false);
  const textLayerScaleRef = useRef<number | null>(null);
  const appliedEyeCareRef = useRef<EyeCareSignature | null>(null);

  const eyeCareRef = useRef<EyeCareSignature>({
    themeId,
    colorMode: pdfColorMode,
    scanEnhance: pdfScanEnhance,
  });
  eyeCareRef.current = {
    themeId,
    colorMode: pdfColorMode,
    scanEnhance: pdfScanEnhance,
  };

  const [hasPainted, setHasPainted] = useState(false);
  const [paintedScale, setPaintedScale] = useState<number | null>(null);
  const [isRendering, setIsRendering] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  // Synchronous state reset when transitioning into 'release' (prevents render->release->render desync)
  const [prevRenderMode, setPrevRenderMode] = useState<PdfPageRenderMode>(renderMode);
  if (renderMode !== prevRenderMode) {
    setPrevRenderMode(renderMode);
    if (renderMode === 'release') {
      setHasPainted(false);
      setPaintedScale(null);
      setIsRendering(false);
      setErrorMessage(null);
    }
  }

  const handleRetry = useCallback(() => {
    renderedKeyRef.current = null;
    setPaintedScale(null);
    textLayerScaleRef.current = null;
    appliedEyeCareRef.current = null;
    setErrorMessage(null);
    setRetryToken((prev) => prev + 1);
  }, []);

  /** Paints raw source canvas onto the visible display canvas and applies eye-care / scan-enhance */
  const paintFromRawCanvas = useCallback(
    (source: HTMLCanvasElement, eyeCare: EyeCareSignature, scale: number): boolean => {
      if (!isMountedRef.current) return false;
      const displayCanvas = canvasRef.current;
      if (!displayCanvas || source.width === 0 || source.height === 0) return false;

      displayCanvas.width = source.width;
      displayCanvas.height = source.height;

      const ctx = displayCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return false;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
      ctx.drawImage(source, 0, 0);

      applyPdfEyeCareToCanvas(displayCanvas, eyeCare);
      hasBitmapRef.current = true;
      appliedEyeCareRef.current = { ...eyeCare };
      setPaintedScale(scale);
      setHasPainted(true);
      return true;
    },
    []
  );

  // Capture actual DOM elements in useLayoutEffect so unmount reliably frees canvas GPU memory
  // BEFORE React nulls out ref.current in passive cleanup.
  useLayoutEffect(() => {
    isMountedRef.current = true;
    const canvas = canvasRef.current;
    const textLayerEl = textLayerRef.current;

    return () => {
      isMountedRef.current = false;
      renderSeqRef.current += 1;
      releaseCanvasEl(canvas);
      if (textLayerEl && textLayerEl.childNodes.length > 0) {
        textLayerEl.innerHTML = '';
      }
      renderedKeyRef.current = null;
      textLayerScaleRef.current = null;
      appliedEyeCareRef.current = null;
      hasBitmapRef.current = false;
    };
  }, []);

  // Synchronously clear DOM backing store when entering 'release' mode
  useLayoutEffect(() => {
    if (renderMode !== 'release') return;
    renderSeqRef.current += 1;
    releaseCanvasEl(canvasRef.current);
    const textLayerEl = textLayerRef.current;
    if (textLayerEl && textLayerEl.childNodes.length > 0) {
      textLayerEl.innerHTML = '';
    }
    renderedKeyRef.current = null;
    textLayerScaleRef.current = null;
    appliedEyeCareRef.current = null;
    hasBitmapRef.current = false;
    setPaintedScale(null);
  }, [renderMode]);

  // Main viewport-gated, race-safe PDF.js render & TextLayer lifecycle
  useEffect(() => {
    // In 'release' or 'keep' (hysteresis band), never start new PDF.js work; abort any prior job.
    if (renderMode !== 'render' || isZooming) {
      setIsRendering(false);
      return;
    }

    if (!coordinator || baseWidth <= 0 || baseHeight <= 0 || renderScale <= 0) {
      return;
    }

    const cssWidth = baseWidth * renderScale;
    const cssHeight = baseHeight * renderScale;
    const pixelRatio = computeEffectivePixelRatio(cssWidth, cssHeight);
    const targetKey = `${renderScale.toFixed(3)}@${pixelRatio.toFixed(2)}`;

    const cachedEntry = pageCache?.get(pageNumber, renderScale, pixelRatio) ?? null;

    // Fast-path 1: already painted at exact resolution & current eye-care settings
    if (
      renderedKeyRef.current === targetKey &&
      hasBitmapRef.current &&
      sameEyeCare(appliedEyeCareRef.current, eyeCareRef.current)
    ) {
      if (isScrolling || textLayerScaleRef.current === renderScale) {
        return;
      }
    }

    // Fast-path 2: cache hit paints in 1 rAF even during fast scrolling (0ms PDF.js cost)
    if (cachedEntry && renderedKeyRef.current !== targetKey && isScrolling) {
      let cancelled = false;
      const rafId = requestAnimationFrame(() => {
        if (cancelled || !isMountedRef.current) return;
        if (paintFromRawCanvas(cachedEntry.canvas, eyeCareRef.current, renderScale)) {
          renderedKeyRef.current = targetKey;
          setIsRendering(false);
          setErrorMessage(null);
        }
      });
      return () => {
        cancelled = true;
        cancelAnimationFrame(rafId);
      };
    }

    // While actively scrolling, defer uncached off-screen buffer pages until scrolling settles
    if (isScrolling && !cachedEntry && priority > 0) {
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    const currentSeq = ++renderSeqRef.current;
    setIsRendering(true);

    const isStale = () =>
      !isMountedRef.current || signal.aborted || currentSeq !== renderSeqRef.current;

    const runRender = async () => {
      try {
        await coordinator.scheduleRender(pageNumber, priority, signal, async (registerCancel) => {
          if (isStale()) return;

          setErrorMessage(null);

          let activeRenderTask: RenderTask | null = null;
          let activeTextLayer: pdfjsLib.TextLayer | null = null;
          let scratchCanvas: HTMLCanvasElement | null = null;
          let lease: PageLeaseHandle | null = null;

          registerCancel(() => {
            if (activeRenderTask) {
              try {
                activeRenderTask.cancel();
              } catch {
                // ignore
              }
            }
            if (activeTextLayer) {
              try {
                activeTextLayer.cancel();
              } catch {
                // ignore
              }
            }
          });

          try {
            lease = await coordinator.acquirePage(pageNumber);

            if (isStale()) return;
            const page = lease.page;
            if (!page) {
              throw new Error(`Page ${pageNumber} not found in PDF document`);
            }

            const baseViewport = page.getViewport({ scale: 1 });
            if (
              !isStale() &&
              (Math.abs(baseViewport.width - baseWidth) > 0.5 ||
                Math.abs(baseViewport.height - baseHeight) > 0.5)
            ) {
              onViewportResolved?.(pageNumber, {
                width: baseViewport.width,
                height: baseViewport.height,
                rotation: baseViewport.rotation,
                scale: 1.0,
              });
            }

            const viewport = page.getViewport({ scale: renderScale });
            const actualCssWidth = viewport.width;
            const actualCssHeight = viewport.height;
            const actualPixelRatio = computeEffectivePixelRatio(actualCssWidth, actualCssHeight);
            const actualKey = `${renderScale.toFixed(3)}@${actualPixelRatio.toFixed(2)}`;

            // Render bitmap if not already painted at this exact resolution
            if (
              renderedKeyRef.current !== actualKey ||
              !hasBitmapRef.current ||
              !sameEyeCare(appliedEyeCareRef.current, eyeCareRef.current)
            ) {
              const latestCached = pageCache?.get(pageNumber, renderScale, actualPixelRatio);
              if (latestCached) {
                if (!isStale() && paintFromRawCanvas(latestCached.canvas, eyeCareRef.current, renderScale)) {
                  renderedKeyRef.current = actualKey;
                }
              } else {
                const physicalWidth = Math.max(1, Math.floor(actualCssWidth * actualPixelRatio));
                const physicalHeight = Math.max(1, Math.floor(actualCssHeight * actualPixelRatio));

                // Render into an offscreen scratch canvas so zoom re-renders swap atomically without flicker
                scratchCanvas = document.createElement('canvas');
                scratchCanvas.width = physicalWidth;
                scratchCanvas.height = physicalHeight;

                const scratchCtx = scratchCanvas.getContext('2d', { willReadFrequently: true });
                if (!scratchCtx) {
                  throw new Error('Failed to acquire 2D canvas context');
                }

                scratchCtx.setTransform(1, 0, 0, 1, 0, 0);
                scratchCtx.fillStyle = '#FFFFFF';
                scratchCtx.fillRect(0, 0, physicalWidth, physicalHeight);
                scratchCtx.setTransform(actualPixelRatio, 0, 0, actualPixelRatio, 0, 0);

                const task = page.render({
                  canvasContext: scratchCtx,
                  canvas: scratchCanvas,
                  viewport,
                });
                activeRenderTask = task;

                await task.promise;
                activeRenderTask = null;

                // Preserve completed raw bitmap in LRU cache even if this mount just aborted,
                // so a rapid remount of the same page hits cache in 0ms instead of re-rendering.
                if (!coordinator.isDestroyed) {
                  pageCache?.set(
                    pageNumber,
                    renderScale,
                    actualPixelRatio,
                    scratchCanvas,
                    actualCssWidth,
                    actualCssHeight
                  );
                }

                if (isStale()) return;

                if (paintFromRawCanvas(scratchCanvas, eyeCareRef.current, renderScale)) {
                  renderedKeyRef.current = actualKey;
                }
              }
            }

            if (!isStale()) {
              setIsRendering(false);
            }

            // Build selectable TextLayer only when scrolling has settled
            const textLayerEl = textLayerRef.current;
            if (!isStale() && textLayerEl && !isScrolling && textLayerScaleRef.current !== renderScale) {
              textLayerEl.innerHTML = '';
              textLayerEl.style.width = `${actualCssWidth}px`;
              textLayerEl.style.height = `${actualCssHeight}px`;
              textLayerEl.style.setProperty('--total-scale-factor', `${renderScale}`);

              try {
                const textLayer = new pdfjsLib.TextLayer({
                  textContentSource: page.streamTextContent({ includeMarkedContent: false }),
                  container: textLayerEl,
                  viewport,
                });
                activeTextLayer = textLayer;
                await textLayer.render();
                activeTextLayer = null;

                if (!isStale()) {
                  textLayerScaleRef.current = renderScale;
                }
              } catch (textError) {
                if (!isCancellationError(textError)) {
                  console.warn(`[PdfPage] Text layer warning on page ${pageNumber}:`, textError);
                }
              }
            }
          } finally {
            releaseCanvasEl(scratchCanvas);
            lease?.release();
          }
        });
      } catch (error) {
        if (isStale() || isCancellationError(error)) {
          return;
        }
        const errObj = error instanceof Error ? error : new Error(String(error));
        setIsRendering(false);
        setErrorMessage(errObj.message);
        onRenderError?.(pageNumber, errObj);
      }
    };

    void runRender();

    return () => {
      renderSeqRef.current += 1;
      controller.abort();
    };
  }, [
    renderMode,
    pageNumber,
    baseWidth,
    baseHeight,
    renderScale,
    isZooming,
    priority,
    isScrolling,
    coordinator,
    pageCache,
    onViewportResolved,
    onRenderError,
    retryToken,
    paintFromRawCanvas,
  ]);

  // Coalesced eye-care / scan-enhance reprocessing ONLY when eye-care settings change on an
  // already-rendered canvas (never collides with an in-flight renderScale update in Effect #1).
  useEffect(() => {
    if (renderMode === 'release' || !hasBitmapRef.current) return;

    const nextEyeCare: EyeCareSignature = {
      themeId,
      colorMode: pdfColorMode,
      scanEnhance: pdfScanEnhance,
    };
    if (sameEyeCare(appliedEyeCareRef.current, nextEyeCare)) {
      return;
    }

    const cssWidth = baseWidth * renderScale;
    const cssHeight = baseHeight * renderScale;
    const pixelRatio = computeEffectivePixelRatio(cssWidth, cssHeight);
    const currentTargetKey = `${renderScale.toFixed(3)}@${pixelRatio.toFixed(2)}`;

    // If Effect #1 is already rendering a new zoom scale, let Effect #1 paint with latest eyeCareRef
    if (renderedKeyRef.current !== currentTargetKey) {
      return;
    }

    const rafId = requestAnimationFrame(() => {
      if (!isMountedRef.current || !hasBitmapRef.current) return;
      if (renderedKeyRef.current !== currentTargetKey) return;

      const cached = pageCache?.get(pageNumber, renderScale, pixelRatio);
      if (cached) {
        paintFromRawCanvas(cached.canvas, nextEyeCare, renderScale);
      } else if (renderMode === 'render') {
        renderedKeyRef.current = null;
        appliedEyeCareRef.current = null;
        setRetryToken((prev) => prev + 1);
      }
    });

    return () => cancelAnimationFrame(rafId);
  }, [
    themeId,
    pdfColorMode,
    pdfScanEnhance,
    renderMode,
    pageNumber,
    baseWidth,
    baseHeight,
    renderScale,
    pageCache,
    paintFromRawCanvas,
  ]);

  const showRenderStatus =
    renderMode === 'render' &&
    (isRendering || !hasPainted || (!isZooming && paintedScale !== renderScale)) &&
    !errorMessage;

  return (
    <div
      className={`pdf-page-surface${className ? ` ${className}` : ''}`}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        position: 'relative',
        backgroundColor: token.colorBgContainer,
        margin: 0,
        overflow: 'hidden',
        borderRadius: token.borderRadiusLG,
        isolation: 'isolate',
      }}
    >
      <canvas
        ref={canvasRef}
        style={{
          display: 'block',
          width: '100%',
          height: '100%',
        }}
        aria-label={`PDF page ${pageNumber}`}
      />
      <div
        ref={textLayerRef}
        className="textLayer"
        style={{
          zIndex: 1,
          transformOrigin: '0 0',
          transform:
            renderScale > 0 && Math.abs(width / Math.max(1, baseWidth * renderScale) - 1) > 0.005
              ? `scale(${width / Math.max(1, baseWidth * renderScale)})`
              : undefined,
        }}
      />
      {showRenderStatus && (
        <div
          className="pdf-page-render-overlay"
          role="status"
          aria-live="polite"
          style={{
            position: 'absolute',
            ...(hasPainted
              ? {
                  top: '50%',
                  left: '50%',
                  transform: 'translate(-50%, -50%)',
                  flexDirection: 'row' as const,
                  padding: `${token.paddingXS} ${token.paddingSM}`,
                  borderRadius: token.borderRadiusLG,
                  backgroundColor: token.colorBgElevated,
                  border: `1px solid ${token.colorBorderSecondary}`,
                  boxShadow: 'var(--reader-shadow-floating)',
                  pointerEvents: 'none' as const,
                }
              : {
                  inset: 0,
                  flexDirection: 'column' as const,
                  backgroundColor: token.colorBgContainer,
                }),
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'center',
            gap: token.marginXS,
            color: token.colorText,
            zIndex: 2,
          }}
        >
          <Spin size="small" />
          <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
            {isZooming
              ? t('reader.optimizingZoom')
              : t('reader.renderingPage', { page: pageNumber })}
          </Text>
        </div>
      )}
      {errorMessage && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            gap: token.marginSM,
            padding: token.padding,
            textAlign: 'center',
            backgroundColor: token.colorBgContainer,
            zIndex: 3,
          }}
        >
          <Text type="danger" strong>
            {t('reader.pageRenderFailed', { page: pageNumber })}
          </Text>
          <Text type="secondary" style={{ fontSize: token.fontSizeSM, maxWidth: '90%' }}>
            {errorMessage}
          </Text>
          <Button size="small" icon={<ReloadOutlined />} onClick={handleRetry}>
            {t('errors.retry')}
          </Button>
        </div>
      )}
    </div>
  );
});
