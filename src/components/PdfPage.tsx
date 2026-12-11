import React, { useRef, useEffect, useState, useCallback } from 'react';
import { Button, Spin, Typography, theme as antdTheme } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import type { PDFPageProxy, RenderTask } from 'pdfjs-dist';
import * as pdfjsLib from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import type { PdfPageCacheManager } from '../utils/pdfPageCache';
import type {
  EpubThemeId,
  PdfColorMode,
  PdfScanEnhanceMode,
} from '../stores/readerSettingsStore';
import { applyPdfEyeCareToCanvas } from '../utils/pdfImageProcessor';

const { Text } = Typography;

export interface PdfDocumentSource {
  getPage: (pageNumber: number) => Promise<PDFPageProxy | null>;
}

interface PdfPageProps {
  pageNumber: number;
  width: number;
  height: number;
  scale: number;
  pdfDocument: PdfDocumentSource | null;
  pageCache?: PdfPageCacheManager;
  themeId: EpubThemeId;
  pdfColorMode: PdfColorMode;
  pdfScanEnhance: PdfScanEnhanceMode;
  onRenderError?: (pageNumber: number, error: Error) => void;
  className?: string;
}

export const PdfPage: React.FC<PdfPageProps> = React.memo(({
  pageNumber,
  width,
  height,
  scale,
  pdfDocument,
  pageCache,
  themeId,
  pdfColorMode,
  pdfScanEnhance,
  onRenderError,
  className,
}) => {
  const { t } = useTranslation();
  const { token } = antdTheme.useToken();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const textLayerInstanceRef = useRef<pdfjsLib.TextLayer | null>(null);
  const renderSeqRef = useRef(0);

  const eyeCareRef = useRef({
    themeId,
    colorMode: pdfColorMode,
    scanEnhance: pdfScanEnhance,
  });
  eyeCareRef.current = {
    themeId,
    colorMode: pdfColorMode,
    scanEnhance: pdfScanEnhance,
  };

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const handleRetry = useCallback(() => {
    setErrorMessage(null);
    setRetryToken((prev) => prev + 1);
  }, []);

  /**
   * Copies the raw PDF.js bitmap onto the display canvas and runs the eye-care
   * / scanned-PDF pixel processor without re-invoking PDF.js.
   */
  const paintDisplayCanvas = useCallback(
    (
      source: HTMLCanvasElement,
      cssWidth: number,
      cssHeight: number,
      eyeCare: { themeId: EpubThemeId; colorMode: PdfColorMode; scanEnhance: PdfScanEnhanceMode }
    ) => {
      const displayCanvas = canvasRef.current;
      if (!displayCanvas || source.width === 0 || source.height === 0) return;

      displayCanvas.width = source.width;
      displayCanvas.height = source.height;
      displayCanvas.style.width = `${cssWidth}px`;
      displayCanvas.style.height = `${cssHeight}px`;

      const ctx = displayCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, displayCanvas.width, displayCanvas.height);
      ctx.drawImage(source, 0, 0);

      applyPdfEyeCareToCanvas(displayCanvas, eyeCare);
    },
    []
  );

  // Release offscreen raw bitmap on unmount
  useEffect(() => {
    return () => {
      if (rawCanvasRef.current) {
        rawCanvasRef.current.width = 0;
        rawCanvasRef.current.height = 0;
        rawCanvasRef.current = null;
      }
    };
  }, []);

  // Re-apply eye-care / scan-enhance immediately when user switches theme or PDF mode
  useEffect(() => {
    if (isLoading || errorMessage) return;
    const raw = rawCanvasRef.current;
    const display = canvasRef.current;
    if (!raw || !display || raw.width === 0 || raw.height === 0) return;

    const cssWidth = parseFloat(display.style.width) || width;
    const cssHeight = parseFloat(display.style.height) || height;

    paintDisplayCanvas(raw, cssWidth, cssHeight, {
      themeId,
      colorMode: pdfColorMode,
      scanEnhance: pdfScanEnhance,
    });
  }, [themeId, pdfColorMode, pdfScanEnhance, isLoading, errorMessage, width, height, paintDisplayCanvas]);

  useEffect(() => {
    if (!pdfDocument || width <= 0 || height <= 0) {
      return;
    }

    const canvas = canvasRef.current;
    const textLayerEl = textLayerRef.current;
    if (!canvas || !textLayerEl) {
      return;
    }

    let cancelled = false;
    const currentSeq = ++renderSeqRef.current;

    const cancelActiveTasks = async () => {
      if (textLayerInstanceRef.current) {
        try {
          textLayerInstanceRef.current.cancel();
        } catch {
          // ignore
        }
        textLayerInstanceRef.current = null;
      }

      if (renderTaskRef.current) {
        const previousTask = renderTaskRef.current;
        renderTaskRef.current = null;
        try {
          previousTask.cancel();
          // Wait for PDF.js to finish releasing the canvas before starting a new render
          await previousTask.promise.catch(() => {});
        } catch {
          // ignore
        }
      }
    };

    const renderPageAndTextLayer = async () => {
      setIsLoading(true);
      setErrorMessage(null);

      await cancelActiveTasks();
      if (cancelled || currentSeq !== renderSeqRef.current) return;

      const pixelRatio = Math.min(window.devicePixelRatio || 1, 3);
      let page: PDFPageProxy | null = null;

      try {
        page = await pdfDocument.getPage(pageNumber);
        if (cancelled || currentSeq !== renderSeqRef.current) {
          page?.cleanup();
          return;
        }
        if (!page) {
          throw new Error(`Page ${pageNumber} not found in PDF document`);
        }

        const baseViewport = page.getViewport({ scale: 1 });
        const fitScale = Math.min(width / baseViewport.width, height / baseViewport.height);
        const viewport = page.getViewport({ scale: fitScale });
        const cssWidth = viewport.width;
        const cssHeight = viewport.height;

        if (!rawCanvasRef.current) {
          rawCanvasRef.current = document.createElement('canvas');
        }
        const rawCanvas = rawCanvasRef.current;

        // Try fast-path raw bitmap cache first
        const cached = pageCache?.get(pageNumber, fitScale, pixelRatio);
        if (cached) {
          rawCanvas.width = cached.canvas.width;
          rawCanvas.height = cached.canvas.height;
          const rawCtx = rawCanvas.getContext('2d', { willReadFrequently: true });
          if (rawCtx) {
            rawCtx.setTransform(1, 0, 0, 1, 0, 0);
            rawCtx.clearRect(0, 0, rawCanvas.width, rawCanvas.height);
            rawCtx.drawImage(cached.canvas, 0, 0);
          }
        } else {
          const physicalWidth = Math.max(1, Math.floor(cssWidth * pixelRatio));
          const physicalHeight = Math.max(1, Math.floor(cssHeight * pixelRatio));

          rawCanvas.width = physicalWidth;
          rawCanvas.height = physicalHeight;

          const rawCtx = rawCanvas.getContext('2d', { willReadFrequently: true });
          if (!rawCtx) {
            throw new Error('Failed to acquire 2D canvas context');
          }

          // Fill clean white base so transparent PDFs render predictably before eye-care mapping
          rawCtx.setTransform(1, 0, 0, 1, 0, 0);
          rawCtx.fillStyle = '#FFFFFF';
          rawCtx.fillRect(0, 0, physicalWidth, physicalHeight);
          rawCtx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

          const task = page.render({
            canvasContext: rawCtx,
            canvas: rawCanvas,
            viewport,
          });
          renderTaskRef.current = task;

          await task.promise;
          renderTaskRef.current = null;

          if (cancelled || currentSeq !== renderSeqRef.current) {
            return;
          }

          // Store clean raw bitmap in LRU cache so theme/filter toggles are instantaneous
          pageCache?.set(pageNumber, fitScale, pixelRatio, rawCanvas, cssWidth, cssHeight);
        }

        // Paint eye-care / scan-enhanced bitmap to visible canvas in one shot (no white flash)
        paintDisplayCanvas(rawCanvas, cssWidth, cssHeight, eyeCareRef.current);

        // Render selectable text layer
        textLayerEl.innerHTML = '';
        textLayerEl.style.width = `${cssWidth}px`;
        textLayerEl.style.height = `${cssHeight}px`;
        textLayerEl.style.setProperty('--total-scale-factor', `${fitScale}`);

        try {
          const textLayer = new pdfjsLib.TextLayer({
            textContentSource: page.streamTextContent({ includeMarkedContent: false }),
            container: textLayerEl,
            viewport,
          });
          textLayerInstanceRef.current = textLayer;
          await textLayer.render();
          if (textLayerInstanceRef.current === textLayer) {
            textLayerInstanceRef.current = null;
          }
        } catch (textError) {
          // Text layer cancellation or font quirk should not hide an already rendered canvas
          if (
            !(
              textError &&
              typeof textError === 'object' &&
              'name' in textError &&
              textError.name === 'AbortException'
            )
          ) {
            console.warn(`[PdfPage] Text layer warning on page ${pageNumber}:`, textError);
          }
        }

        if (!cancelled && currentSeq === renderSeqRef.current) {
          setIsLoading(false);
        }
      } catch (error) {
        if (
          cancelled ||
          (error &&
            typeof error === 'object' &&
            'name' in error &&
            error.name === 'RenderingCancelledException')
        ) {
          return;
        }

        if (currentSeq === renderSeqRef.current) {
          const errObj = error instanceof Error ? error : new Error(String(error));
          setErrorMessage(errObj.message);
          setIsLoading(false);
          onRenderError?.(pageNumber, errObj);
        }
      } finally {
        page?.cleanup();
      }
    };

    renderPageAndTextLayer();

    return () => {
      cancelled = true;
      if (renderTaskRef.current) {
        try {
          renderTaskRef.current.cancel();
        } catch {
          // ignore
        }
      }
      if (textLayerInstanceRef.current) {
        try {
          textLayerInstanceRef.current.cancel();
        } catch {
          // ignore
        }
        textLayerInstanceRef.current = null;
      }
      textLayerEl.innerHTML = '';
    };
  }, [pageNumber, width, height, scale, pdfDocument, pageCache, onRenderError, retryToken, paintDisplayCanvas]);

  return (
    <div
      className={className}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        position: 'relative',
        backgroundColor: token.colorBgContainer,
        boxShadow: token.boxShadow,
        margin: 0,
        overflow: 'hidden',
        borderRadius: 2,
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
        style={{ zIndex: 1 }}
      />
      {isLoading && !errorMessage && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'center',
            alignItems: 'center',
            gap: token.marginXS,
            backgroundColor: token.colorBgContainer,
            zIndex: 2,
          }}
        >
          <Spin size="small" />
          <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
            {t('reader.loadingPage', { page: pageNumber })}
          </Text>
        </div>
      )}
      {errorMessage && !isLoading && (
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
