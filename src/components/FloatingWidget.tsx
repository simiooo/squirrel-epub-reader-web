import React, { useRef, useState, useEffect, useCallback, useLayoutEffect } from 'react';
import { Button, Space, Tooltip, theme } from 'antd';
import {
  CompressOutlined,
  MinusOutlined,
  ExpandOutlined,
  HolderOutlined,
} from '@ant-design/icons';
import { useTranslation } from 'react-i18next';
import type { FloatingWidgetMode } from '../stores/readerSettingsStore';

const SAFE_MARGIN = 16;
const DRAG_THRESHOLD_PX = 4;

export interface DragHandleProps {
  'data-drag-handle': 'true';
  style: React.CSSProperties;
  'aria-label': string;
}

export interface FloatingWidgetRenderHelpers {
  mode: FloatingWidgetMode;
  isDragging: boolean;
  dragHandleProps: DragHandleProps;
  modeControls: React.ReactNode;
}

interface FloatingWidgetProps {
  id: string;
  mode: FloatingWidgetMode;
  onModeChange: (mode: FloatingWidgetMode) => void;
  xRatio: number | null;
  yRatio: number | null;
  defaultAnchor: { xRatio: number; yRatio: number };
  onPositionChange: (xRatio: number, yRatio: number) => void;
  zIndex: number;
  onBringToFront?: () => void;
  ariaLabel: string;
  renderCollapsed: (helpers: FloatingWidgetRenderHelpers) => React.ReactNode;
  renderMinimal: (helpers: FloatingWidgetRenderHelpers) => React.ReactNode;
  renderFull: (helpers: FloatingWidgetRenderHelpers) => React.ReactNode;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest(
      'button, a, input, textarea, select, [role="slider"], .ant-slider, .ant-segmented, .ant-input-number, .ant-input-affix-wrapper, .ant-tree, [data-no-drag="true"]'
    )
  );
}

function computePixelPosition(
  xRatio: number,
  yRatio: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number
): { x: number; y: number } {
  const maxX = Math.max(SAFE_MARGIN, viewportWidth - width - SAFE_MARGIN);
  const maxY = Math.max(SAFE_MARGIN, viewportHeight - height - SAFE_MARGIN);
  const travelX = Math.max(0, maxX - SAFE_MARGIN);
  const travelY = Math.max(0, maxY - SAFE_MARGIN);

  return {
    x: Math.round(SAFE_MARGIN + Math.min(1, Math.max(0, xRatio)) * travelX),
    y: Math.round(SAFE_MARGIN + Math.min(1, Math.max(0, yRatio)) * travelY),
  };
}

function computeRatioFromPixel(
  x: number,
  y: number,
  width: number,
  height: number,
  viewportWidth: number,
  viewportHeight: number
): { xRatio: number; yRatio: number } {
  const maxX = Math.max(SAFE_MARGIN, viewportWidth - width - SAFE_MARGIN);
  const maxY = Math.max(SAFE_MARGIN, viewportHeight - height - SAFE_MARGIN);
  const travelX = maxX - SAFE_MARGIN;
  const travelY = maxY - SAFE_MARGIN;

  return {
    xRatio: travelX > 0 ? Math.min(1, Math.max(0, (x - SAFE_MARGIN) / travelX)) : 0.5,
    yRatio: travelY > 0 ? Math.min(1, Math.max(0, (y - SAFE_MARGIN) / travelY)) : 0.5,
  };
}

export const FloatingWidget: React.FC<FloatingWidgetProps> = ({
  id,
  mode,
  onModeChange,
  xRatio,
  yRatio,
  defaultAnchor,
  onPositionChange,
  zIndex,
  onBringToFront,
  ariaLabel,
  renderCollapsed,
  renderMinimal,
  renderFull,
}) => {
  const { t } = useTranslation();
  const { token } = theme.useToken();
  const containerRef = useRef<HTMLDivElement>(null);

  const effectiveXRatio = xRatio ?? defaultAnchor.xRatio;
  const effectiveYRatio = yRatio ?? defaultAnchor.yRatio;

  const [isDragging, setIsDragging] = useState(false);
  const [coords, setCoords] = useState<{ x: number; y: number }>({
    x: SAFE_MARGIN,
    y: SAFE_MARGIN,
  });
  const [measured, setMeasured] = useState(false);

  const dragStateRef = useRef<{
    active: boolean;
    pointerId: number;
    startClientX: number;
    startClientY: number;
    latestClientX: number;
    latestClientY: number;
    originX: number;
    originY: number;
    moved: boolean;
    width: number;
    height: number;
    rafId: number | null;
  }>({
    active: false,
    pointerId: -1,
    startClientX: 0,
    startClientY: 0,
    latestClientX: 0,
    latestClientY: 0,
    originX: 0,
    originY: 0,
    moved: false,
    width: 0,
    height: 0,
    rafId: null,
  });

  const lastDraggedAtRef = useRef(0);
  const cleanupWindowListenersRef = useRef<(() => void) | null>(null);
  const syncRafRef = useRef<number | null>(null);

  const detachWindowListeners = useCallback(() => {
    if (cleanupWindowListenersRef.current) {
      cleanupWindowListenersRef.current();
      cleanupWindowListenersRef.current = null;
    }
    if (dragStateRef.current.rafId !== null) {
      cancelAnimationFrame(dragStateRef.current.rafId);
      dragStateRef.current.rafId = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      detachWindowListeners();
      if (syncRafRef.current !== null) {
        cancelAnimationFrame(syncRafRef.current);
        syncRafRef.current = null;
      }
    };
  }, [detachWindowListeners]);

  const syncPositionToViewport = useCallback(() => {
    const el = containerRef.current;
    if (!el || dragStateRef.current.active) return;

    const rect = el.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const next = computePixelPosition(
      effectiveXRatio,
      effectiveYRatio,
      rect.width,
      rect.height,
      window.innerWidth,
      window.innerHeight
    );
    setCoords((prev) => (prev.x === next.x && prev.y === next.y ? prev : next));
    setMeasured(true);
  }, [effectiveXRatio, effectiveYRatio]);

  // Synchronize placement whenever mode, stored ratio, or widget size changes
  useLayoutEffect(() => {
    syncPositionToViewport();
  }, [mode, syncPositionToViewport]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;

    const scheduleSync = () => {
      if (syncRafRef.current !== null) return;
      syncRafRef.current = requestAnimationFrame(() => {
        syncRafRef.current = null;
        syncPositionToViewport();
      });
    };

    const observer = new ResizeObserver(scheduleSync);
    observer.observe(el);

    window.addEventListener('resize', scheduleSync);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', scheduleSync);
      if (syncRafRef.current !== null) {
        cancelAnimationFrame(syncRafRef.current);
        syncRafRef.current = null;
      }
    };
  }, [syncPositionToViewport]);

  const handleWindowPointerMove = useCallback((e: PointerEvent) => {
    const drag = dragStateRef.current;
    if (!drag.active || drag.pointerId !== e.pointerId) return;

    drag.latestClientX = e.clientX;
    drag.latestClientY = e.clientY;

    if (!drag.moved) {
      const dx = e.clientX - drag.startClientX;
      const dy = e.clientY - drag.startClientY;
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
      drag.moved = true;
      setIsDragging(true);
      window.getSelection()?.removeAllRanges();
    }

    // Coalesce high-frequency pointermove events to 1 GPU transform write per frame (zero React re-renders)
    if (drag.rafId === null) {
      drag.rafId = requestAnimationFrame(() => {
        drag.rafId = null;
        if (!drag.active) return;

        const el = containerRef.current;
        if (!el) return;

        const dx = drag.latestClientX - drag.startClientX;
        const dy = drag.latestClientY - drag.startClientY;
        const maxX = Math.max(SAFE_MARGIN, window.innerWidth - drag.width - SAFE_MARGIN);
        const maxY = Math.max(SAFE_MARGIN, window.innerHeight - drag.height - SAFE_MARGIN);
        const nextX = Math.round(Math.min(maxX, Math.max(SAFE_MARGIN, drag.originX + dx)));
        const nextY = Math.round(Math.min(maxY, Math.max(SAFE_MARGIN, drag.originY + dy)));

        el.style.transform = `translate3d(${nextX}px, ${nextY}px, 0)`;
      });
    }
  }, []);

  const finishDrag = useCallback(
    (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag.active || drag.pointerId !== e.pointerId) return;

      detachWindowListeners();

      const wasMoved = drag.moved;
      drag.active = false;
      drag.moved = false;

      if (wasMoved) {
        lastDraggedAtRef.current = Date.now();
        setIsDragging(false);

        const maxX = Math.max(SAFE_MARGIN, window.innerWidth - drag.width - SAFE_MARGIN);
        const maxY = Math.max(SAFE_MARGIN, window.innerHeight - drag.height - SAFE_MARGIN);
        const finalX = Math.round(
          Math.min(maxX, Math.max(SAFE_MARGIN, drag.originX + (e.clientX - drag.startClientX)))
        );
        const finalY = Math.round(
          Math.min(maxY, Math.max(SAFE_MARGIN, drag.originY + (e.clientY - drag.startClientY)))
        );

        setCoords({ x: finalX, y: finalY });

        const ratio = computeRatioFromPixel(
          finalX,
          finalY,
          drag.width,
          drag.height,
          window.innerWidth,
          window.innerHeight
        );
        onPositionChange(ratio.xRatio, ratio.yRatio);
      }
    },
    [detachWindowListeners, onPositionChange]
  );

  const startDrag = useCallback(
    (e: React.PointerEvent<HTMLElement>, allowOnButtons = false) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (!allowOnButtons && isInteractiveTarget(e.target)) return;

      const el = containerRef.current;
      if (!el) return;

      onBringToFront?.();
      detachWindowListeners();

      const rect = el.getBoundingClientRect();
      dragStateRef.current = {
        active: true,
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        latestClientX: e.clientX,
        latestClientY: e.clientY,
        originX: rect.left,
        originY: rect.top,
        moved: false,
        width: rect.width,
        height: rect.height,
        rafId: null,
      };

      // Track on window without setPointerCapture on pointerdown so child <button>
      // elements still receive native click events when movement stays below threshold.
      const onMove = (ev: PointerEvent) => handleWindowPointerMove(ev);
      const onUp = (ev: PointerEvent) => finishDrag(ev);

      window.addEventListener('pointermove', onMove, { passive: true });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);

      cleanupWindowListenersRef.current = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
    },
    [detachWindowListeners, finishDrag, handleWindowPointerMove, onBringToFront]
  );

  const handleClickCapture = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (Date.now() - lastDraggedAtRef.current < 220) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, []);

  const dragHandleProps: DragHandleProps = {
    'data-drag-handle': 'true',
    style: {
      cursor: isDragging ? 'grabbing' : 'grab',
      touchAction: 'none',
    },
    'aria-label': t('reader.dragToMove'),
  };

  const modeControls = (
    <Space size={2} data-no-drag="true">
      {mode !== 'collapsed' && (
        <Tooltip title={t('reader.modeCollapsed')}>
          <Button
            type="text"
            size="small"
            shape="circle"
            icon={<CompressOutlined style={{ fontSize: 12 }} />}
            onClick={() => onModeChange('collapsed')}
            aria-label={t('reader.modeCollapsed')}
          />
        </Tooltip>
      )}
      {mode !== 'minimal' && (
        <Tooltip title={t('reader.modeMinimal')}>
          <Button
            type="text"
            size="small"
            shape="circle"
            icon={<MinusOutlined style={{ fontSize: 12 }} />}
            onClick={() => onModeChange('minimal')}
            aria-label={t('reader.modeMinimal')}
          />
        </Tooltip>
      )}
      {mode !== 'full' && (
        <Tooltip title={t('reader.modeFull')}>
          <Button
            type="text"
            size="small"
            shape="circle"
            icon={<ExpandOutlined style={{ fontSize: 12 }} />}
            onClick={() => onModeChange('full')}
            aria-label={t('reader.modeFull')}
          />
        </Tooltip>
      )}
    </Space>
  );

  const helpers: FloatingWidgetRenderHelpers = {
    mode,
    isDragging,
    dragHandleProps,
    modeControls,
  };

  const borderRadius = mode === 'full' ? token.borderRadiusOuter : 999;

  return (
    <div
      ref={containerRef}
      data-floating-widget={id}
      role="region"
      aria-label={ariaLabel}
      onClickCapture={handleClickCapture}
      onDragStart={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (mode === 'collapsed') {
          startDrag(e, true);
        } else if (
          e.target instanceof Element &&
          e.target.closest('[data-drag-handle="true"]')
        ) {
          startDrag(e, false);
        } else {
          onBringToFront?.();
        }
      }}
      className={`floating-widget-shell ${isDragging ? 'is-dragging' : ''}`}
      style={{
        position: 'fixed',
        top: 0,
        left: 0,
        transform: `translate3d(${coords.x}px, ${coords.y}px, 0)`,
        zIndex,
        borderRadius,
        backgroundColor: token.colorBgElevated,
        border: `1px solid ${token.colorBorderSecondary}`,
        boxShadow: isDragging ? undefined : 'var(--reader-shadow-floating)',
        color: token.colorText,
        opacity: measured ? 1 : 0,
        touchAction: mode === 'collapsed' ? 'none' : undefined,
        cursor: mode === 'collapsed' ? (isDragging ? 'grabbing' : 'grab') : undefined,
      }}
    >
      {mode === 'collapsed' && renderCollapsed(helpers)}
      {mode === 'minimal' && renderMinimal(helpers)}
      {mode === 'full' && renderFull(helpers)}
    </div>
  );
};

export const FloatingDragGrip: React.FC<{
  dragHandleProps: DragHandleProps;
}> = ({ dragHandleProps }) => {
  const { token } = theme.useToken();
  return (
    <span
      {...dragHandleProps}
      className="floating-drag-grip"
      style={{
        ...dragHandleProps.style,
        color: token.colorTextQuaternary,
      }}
    >
      <HolderOutlined style={{ fontSize: 13 }} />
    </span>
  );
};
