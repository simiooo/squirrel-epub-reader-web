import React from 'react';
import { useTranslation } from 'react-i18next';
import { Badge, Tooltip, theme } from 'antd';
import { MobileOutlined } from '@ant-design/icons';
import { useGestureStore } from '../../stores/gestureStore';

interface GestureIndicatorProps {
  onClick?: () => void;
}

export const GestureIndicator: React.FC<GestureIndicatorProps> = ({ onClick }) => {
  const { t } = useTranslation();
  const { token } = theme.useToken();

  const enabled = useGestureStore((state) => state.settings.enabled);
  const gestureState = useGestureStore((state) => state.runtime.state);
  const isInitializing = useGestureStore((state) => state.runtime.isInitializing);
  const error = useGestureStore((state) => state.runtime.error);
  const toggleEnabled = useGestureStore((state) => state.toggleEnabled);

  const handleClick = () => {
    if (onClick) {
      onClick();
    } else {
      toggleEnabled();
    }
  };

  const getStatusColor = () => {
    if (!enabled) return 'default';
    if (isInitializing) return 'processing';
    if (error) return 'error';
    switch (gestureState) {
      case 'tracking':
        return 'processing';
      case 'pinch':
        return 'success';
      case 'scroll':
        return 'warning';
      default:
        return 'default';
    }
  };

  const getStatusText = () => {
    if (!enabled) return t('gesture.off') || '关闭';
    if (isInitializing) return t('gesture.initializing') || '...';
    if (error) return t('gesture.error') || '错误';
    switch (gestureState) {
      case 'tracking':
        return '🖐️';
      case 'pinch':
        return '🤏';
      case 'scroll':
        return '✌️';
      default:
        return t('gesture.on') || '开启';
    }
  };

  const textColor = enabled ? token.colorPrimary : token.colorTextSecondary;

  return (
    <Tooltip title={`${t('gesture.title')} - ${t('gesture.clickToToggle')}`}>
      <button
        type="button"
        onClick={handleClick}
        aria-label={t('gesture.title')}
        className="gesture-indicator-pill"
        style={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 5,
          height: 28,
          padding: '0 10px',
          borderRadius: 999,
          backgroundColor: token.colorFillTertiary,
          cursor: 'pointer',
          transition: 'background-color 0.2s ease, border-color 0.2s ease',
          border: enabled ? `1px solid ${token.colorPrimary}` : `1px solid ${token.colorBorderSecondary}`,
          fontSize: token.fontSizeSM,
          lineHeight: 1,
          color: textColor,
        }}
      >
        <Badge status={getStatusColor()} />
        <MobileOutlined style={{ fontSize: token.fontSizeSM, color: textColor }} />
        <span style={{ fontSize: token.fontSizeSM, fontWeight: 500, color: textColor }}>
          {getStatusText()}
        </span>
      </button>
    </Tooltip>
  );
};
