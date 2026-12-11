import React, { useRef, useEffect, useState, useCallback } from 'react';
import { Button, Spin, Typography, theme as antdTheme } from 'antd';
import { ReloadOutlined } from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import type { PDFPageProxy, RenderTask } from 'pdfjs-dist';
import * as pdfjsLib from 'pdfjs-dist';
import 'pdfjs-dist/web/pdf_viewer.css';
import type { PdfPageCacheManager } from '../utils/pdfPageCache';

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
  onRenderError,
  className,
}) => {
  const { t } = useTranslation();
  const { token } = antdTheme.useToken();

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const renderTaskRef = useRef<RenderTask | null>(null);
  const textLayerInstanceRef = useRef<pdfjsLib.TextLayer | null>(null);
  const renderSeqRef = useRef(0);

  const [isLoading, setIsLoading] = useState(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [retryToken, setRetryToken] = useState(0);

  const handleRetry = useCallback(() => {
    setErrorMessage(null);
    setRetryToken((prev) => prev + 1);
  }, []);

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

        // Try fast-path bitmap cache first
        const cached = pageCache?.get(pageNumber, fitScale, pixelRatio);
        if (cached) {
          canvas.width = cached.canvas.width;
          canvas.height = cached.canvas.height;
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${cssHeight}px`;

          const ctx = canvas.getContext('2d');
          if (ctx) {
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(cached.canvas, 0, 0);
          }
        } else {
          const physicalWidth = Math.max(1, Math.floor(cssWidth * pixelRatio));
          const physicalHeight = Math.max(1, Math.floor(cssHeight * pixelRatio));

          canvas.width = physicalWidth;
          canvas.height = physicalHeight;
          canvas.style.width = `${cssWidth}px`;
          canvas.style.height = `${cssHeight}px`;

          const ctx = canvas.getContext('2d');
          if (!ctx) {
            throw new Error('Failed to acquire 2D canvas context');
          }

          ctx.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0);

          const task = page.render({
            canvasContext: ctx,
            canvas,
            viewport,
          });
          renderTaskRef.current = task;

          await task.promise;
          renderTaskRef.current = null;

          if (cancelled || currentSeq !== renderSeqRef.current) {
            return;
          }

          pageCache?.set(pageNumber, fitScale, pixelRatio, canvas, cssWidth, cssHeight);
        }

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
  }, [pageNumber, width, height, scale, pdfDocument, pageCache, onRenderError, retryToken]);

  return (
    <div
      className={className}
      style={{
        width: `${width}px`,
        height: `${height}px`,
        position: 'relative',
        backgroundColor: token.colorBgContainer,
        boxShadow: token.boxShadow,
        margin: '0 auto 16px',
        overflow: 'hidden',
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
            backgroundColor: 'rgba(255, 255, 255, 0.72)',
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
