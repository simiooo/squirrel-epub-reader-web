import React, { useRef, useEffect, useLayoutEffect, useState, useCallback } from 'react';
import { Button, Spin, Tooltip, Typography, theme as antdTheme } from 'antd';
import {
  ReloadOutlined,
  RetweetOutlined,
  RotateRightOutlined,
  UndoOutlined,
} from '@ant-design/icons';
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
import type { PdfPageRotation, PdfViewport } from '../types/pdf';
import { applyPdfEyeCareToCanvas } from '../utils/pdfImageProcessor';
import { normalizePdfRotation, type PdfRotationDelta } from '../utils/pdfPageRotation';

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

function buildRenderKey(
  scale: number,
  pixelRatio: number,
  rotation: PdfPageRotation
): string {
  return `${scale.toFixed(3)}@${pixelRatio.toFixed(2)}@r${rotation}`;
}

function buildTextLayerKey(scale: number, rotation: PdfPageRotation): string {
  return `${scale.toFixed(3)}@r${rotation}`;
}

interface PdfPageProps {
  pageNumber: number;
  width: number;
  height: number;
  baseWidth: number;
  baseHeight: number;
  rotation: PdfPageRotation;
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
  onRotatePage?: (pageNumber: number, delta: PdfRotationDelta) => void;
  onResetPageRotation?: (pageNumber: number) => void;
}

export const PdfPage: React.FC<PdfPageProps> = React.memo(({
  pageNumber,
  width,
  height,
  baseWidth,
  baseHeight,
  rotation,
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
  onRotatePage,
  onResetPageRotation,
}) => {
  const { t } = useTranslation();
  const { token } = antdTheme.useToken();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const isMountedRef = useRef(true);
  const renderSeqRef = useRef(0);
  const renderedKeyRef = useRef<string | null>(null);
  const hasBitmapRef = useRef(false);
  const paintedRotationRef = useRef<PdfPageRotation | null>(null);
  const textLayerKeyRef = useRef<string | null>(null);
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
  const [paintedRotation, setPaintedRotation] = useState<PdfPageRotation | null>(null);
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
      setPaintedRotation(null);
      setIsRendering(false);
      setErrorMessage(null);
    }
  }

  const handleRetry = useCallback(() => {
    renderedKeyRef.current = null;
    paintedRotationRef.current = null;
    setPaintedScale(null);
    setPaintedRotation(null);
    textLayerKeyRef.current = null;
    appliedEyeCareRef.current = null;
    setErrorMessage(null);
    setRetryToken((prev) => prev + 1);
  }, []);

  /** Paints raw source canvas onto the visible display canvas and applies eye-care / scan-enhance */
  const paintFromRawCanvas = useCallback(
    (
      source: HTMLCanvasElement,
      eyeCare: EyeCareSignature,
      scale: number,
      rot: PdfPageRotation
    ): boolean => {
      if (!isMountedRef.current) return false;
      const displayCanvas = canvasRef.current;
      if (!displayCanvas || source.width === 0 || source.height === 0) return false;

      displayCanvas.width = source.width;
      displayCanvas.height = source.height;
      displayCanvas.style.transform = '';
      displayCanvas.style.opacity = '1';

      const ctx = displayCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return false;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
      ctx.drawImage(source, 0, 0);

      applyPdfEyeCareToCanvas(displayCanvas, eyeCare);
      hasBitmapRef.current = true;
      paintedRotationRef.current = rot;
      appliedEyeCareRef.current = { ...eyeCare };
      setPaintedScale(scale);
      setPaintedRotation(rot);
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
      paintedRotationRef.current = null;
      textLayerKeyRef.current = null;
      appliedEyeCareRef.current = null;
      hasBitmapRef.current = false;
    };
  }, []);

  // Synchronously clear DOM backing store when entering 'release' mode
  useLayoutEffect(() => {
    if (renderMode !== 'release') return;
    renderSeqRef.current += 1;
    const canvas = canvasRef.current;
    releaseCanvasEl(canvas);
    if (canvas) {
      canvas.style.transform = '';
      canvas.style.opacity = '1';
    }
    const textLayerEl = textLayerRef.current;
    if (textLayerEl && textLayerEl.childNodes.length > 0) {
      textLayerEl.innerHTML = '';
    }
    renderedKeyRef.current = null;
    paintedRotationRef.current = null;
    textLayerKeyRef.current = null;
    appliedEyeCareRef.current = null;
    hasBitmapRef.current = false;
    setPaintedScale(null);
    setPaintedRotation(null);
  }, [renderMode]);

  // Provide instant 0ms visual feedback on 180° flip and avoid stretched artifacts on 90°/270°
  // while PDF.js renders the rotated bitmap and TextLayer in the background.
  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !hasBitmapRef.current || paintedRotationRef.current === null) return;
    const delta = (((rotation - paintedRotationRef.current) % 360) + 360) % 360;
    if (delta === 180) {
      canvas.style.transform = 'rotate(180deg)';
      canvas.style.opacity = '1';
    } else if (delta === 90 || delta === 270) {
      canvas.style.transform = '';
      canvas.style.opacity = '0';
    } else {
      canvas.style.transform = '';
      canvas.style.opacity = '1';
    }
  }, [rotation]);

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
    const targetKey = buildRenderKey(renderScale, pixelRatio, rotation);
    const targetTextKey = buildTextLayerKey(renderScale, rotation);

    const cachedEntry = pageCache?.get(pageNumber, renderScale, pixelRatio, rotation) ?? null;

    // Fast-path 1: already painted at exact resolution, rotation & current eye-care settings
    if (
      renderedKeyRef.current === targetKey &&
      hasBitmapRef.current &&
      sameEyeCare(appliedEyeCareRef.current, eyeCareRef.current)
    ) {
      if (isScrolling || textLayerKeyRef.current === targetTextKey) {
        return;
      }
    }

    // Fast-path 2: cache hit paints in 1 rAF even during fast scrolling (0ms PDF.js cost)
    if (cachedEntry && renderedKeyRef.current !== targetKey && isScrolling) {
      let cancelled = false;
      const rafId = requestAnimationFrame(() => {
        if (cancelled || !isMountedRef.current) return;
        if (paintFromRawCanvas(cachedEntry.canvas, eyeCareRef.current, renderScale, rotation)) {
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

            const intrinsicViewport = page.getViewport({ scale: 1 });
            const effectiveRotation = normalizePdfRotation((page.rotate || 0) + rotation);
            const effectiveBaseViewport = page.getViewport({
              scale: 1,
              rotation: effectiveRotation,
            });
            if (
              !isStale() &&
              (Math.abs(effectiveBaseViewport.width - baseWidth) > 0.5 ||
                Math.abs(effectiveBaseViewport.height - baseHeight) > 0.5)
            ) {
              onViewportResolved?.(pageNumber, {
                width: intrinsicViewport.width,
                height: intrinsicViewport.height,
                rotation: intrinsicViewport.rotation,
                scale: 1.0,
              });
            }

            const viewport = page.getViewport({
              scale: renderScale,
              rotation: effectiveRotation,
            });
            const actualCssWidth = viewport.width;
            const actualCssHeight = viewport.height;
            const actualPixelRatio = computeEffectivePixelRatio(actualCssWidth, actualCssHeight);
            const actualKey = buildRenderKey(renderScale, actualPixelRatio, rotation);

            // Render bitmap if not already painted at this exact resolution & rotation
            if (
              renderedKeyRef.current !== actualKey ||
              !hasBitmapRef.current ||
              !sameEyeCare(appliedEyeCareRef.current, eyeCareRef.current)
            ) {
              const latestCached = pageCache?.get(
                pageNumber,
                renderScale,
                actualPixelRatio,
                rotation
              );
              if (latestCached) {
                if (
                  !isStale() &&
                  paintFromRawCanvas(latestCached.canvas, eyeCareRef.current, renderScale, rotation)
                ) {
                  renderedKeyRef.current = actualKey;
                }
              } else {
                const physicalWidth = Math.max(1, Math.floor(actualCssWidth * actualPixelRatio));
                const physicalHeight = Math.max(1, Math.floor(actualCssHeight * actualPixelRatio));

                // Render into an offscreen scratch canvas so zoom/rotation re-renders swap atomically without flicker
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
                    actualCssHeight,
                    rotation
                  );
                }

                if (isStale()) return;

                if (paintFromRawCanvas(scratchCanvas, eyeCareRef.current, renderScale, rotation)) {
                  renderedKeyRef.current = actualKey;
                }
              }
            }

            if (!isStale()) {
              setIsRendering(false);
            }

            // Build selectable TextLayer only when scrolling has settled
            const textLayerEl = textLayerRef.current;
            if (!isStale() && textLayerEl && !isScrolling && textLayerKeyRef.current !== targetTextKey) {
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
                  textLayerKeyRef.current = targetTextKey;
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
    rotation,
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
    const currentTargetKey = buildRenderKey(renderScale, pixelRatio, rotation);

    // If Effect #1 is already rendering a new zoom scale or rotation, let Effect #1 paint with latest eyeCareRef
    if (renderedKeyRef.current !== currentTargetKey) {
      return;
    }

    const rafId = requestAnimationFrame(() => {
      if (!isMountedRef.current || !hasBitmapRef.current) return;
      if (renderedKeyRef.current !== currentTargetKey) return;

      const cached = pageCache?.get(pageNumber, renderScale, pixelRatio, rotation);
      if (cached) {
        paintFromRawCanvas(cached.canvas, nextEyeCare, renderScale, rotation);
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
    rotation,
    renderScale,
    pageCache,
    paintFromRawCanvas,
  ]);

  const showRenderStatus =
    renderMode === 'render' &&
    (isRendering ||
      !hasPainted ||
      (!isZooming && (paintedScale !== renderScale || paintedRotation !== rotation))) &&
    !errorMessage;

  return (
    <div
      className="pdf-page-frame"
      style={{
        width: `${width}px`,
        height: `${height}px`,
        position: 'relative',
        margin: 0,
        boxSizing: 'border-box',
        border: `1px solid ${token.colorBorderSecondary}`,
        borderRadius: token.borderRadiusLG,
        overflow: 'hidden',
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
      {onRotatePage && !errorMessage && (
        <div
          className={`pdf-page-quick-actions ${rotation !== 0 ? 'is-rotated' : ''}`}
          onPointerDown={(e) => e.stopPropagation()}
          style={{
            backgroundColor: token.colorBgElevated,
            borderColor: token.colorBorderSecondary,
          }}
        >
          {rotation !== 0 && (
            <span
              className="pdf-page-rotation-badge tabular-nums"
              style={{ color: token.colorPrimary }}
            >
              {rotation}°
            </span>
          )}
          <div className="pdf-page-quick-buttons">
            <Tooltip title={t('reader.pdfFlip180Page', { page: pageNumber })} placement="left">
              <Button
                type={rotation === 180 ? 'primary' : 'text'}
                size="small"
                shape="circle"
                icon={<RetweetOutlined />}
                onClick={() => onRotatePage(pageNumber, 180)}
                aria-label={t('reader.pdfFlip180Page', { page: pageNumber })}
              />
            </Tooltip>
            <Tooltip title={t('reader.pdfRotateCwPage', { page: pageNumber })} placement="left">
              <Button
                type={rotation === 90 || rotation === 270 ? 'primary' : 'text'}
                size="small"
                shape="circle"
                icon={<RotateRightOutlined />}
                onClick={() => onRotatePage(pageNumber, 90)}
                aria-label={t('reader.pdfRotateCwPage', { page: pageNumber })}
              />
            </Tooltip>
            {rotation !== 0 && onResetPageRotation && (
              <Tooltip title={t('reader.pdfResetPageRotation')} placement="left">
                <Button
                  type="text"
                  size="small"
                  shape="circle"
                  icon={<UndoOutlined />}
                  onClick={() => onResetPageRotation(pageNumber)}
                  aria-label={t('reader.pdfResetPageRotation')}
                />
              </Tooltip>
            )}
          </div>
        </div>
      )}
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
                  backgroundColor: 'transparent',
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
            backgroundColor: 'transparent',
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
