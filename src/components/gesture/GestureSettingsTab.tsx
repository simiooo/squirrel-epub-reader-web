import React from 'react';
import { useTranslation } from 'react-i18next';
import { Switch, Slider, Typography, Space, Card, theme } from 'antd';
import { useGestureStore } from '../../stores/gestureStore';

const { Text } = Typography;

export const GestureSettingsTab: React.FC = () => {
  const { t } = useTranslation();
  const { token } = theme.useToken();

  const enabled = useGestureStore((state) => state.settings.enabled);
  const sensitivity = useGestureStore((state) => state.settings.sensitivity);
  const scrollSpeed = useGestureStore((state) => state.settings.scrollSpeed);
  const updateSettings = useGestureStore((state) => state.updateSettings);

  const scrollSpeedMarks = {
    1: '1',
    5: t('gesture.scrollSpeedMedium') || '中等',
    10: '10',
  };

  return (
    <Card size="small" style={{ borderRadius: token.borderRadiusLG }}>
      <Space direction="vertical" style={{ width: '100%' }} size={16}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
          }}
        >
          <Text strong style={{ fontSize: 14 }}>
            {t('gesture.enable')}
          </Text>
          <Switch
            checked={enabled}
            onChange={(checked) => updateSettings({ enabled: checked })}
          />
        </div>

        <div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 4 }}>
            <Text type="secondary" style={{ fontSize: 12 }}>
              {t('gesture.sensitivity')}
            </Text>
            <Text strong className="tabular-nums" style={{ fontSize: 13 }}>
              {sensitivity.toFixed(1)}x
            </Text>
          </div>
          <Slider
            min={0.5}
            max={1.5}
            step={0.1}
            value={sensitivity}
            onChange={(value) => updateSettings({ sensitivity: value })}
            disabled={!enabled}
          />
        </div>

        <div>
          <Text type="secondary" style={{ fontSize: 12, marginBottom: 6, display: 'block' }}>
            {t('gesture.scrollSpeed')}
          </Text>
          <Slider
            min={1}
            max={10}
            marks={scrollSpeedMarks}
            value={scrollSpeed}
            onChange={(value) => updateSettings({ scrollSpeed: value })}
            disabled={!enabled}
          />
        </div>

        <div>
          <Text type="secondary" style={{ fontSize: 12, marginBottom: 8, display: 'block' }}>
            {t('gesture.instructions')}
          </Text>
          <div
            style={{
              background: token.colorFillAlter,
              border: `1px solid ${token.colorBorderSecondary}`,
              borderRadius: token.borderRadius,
              padding: '12px 14px',
            }}
          >
            <Space direction="vertical" size={6}>
              <Text style={{ fontSize: 13 }}>
                <span style={{ marginRight: 8 }}>🖐️</span>
                {t('gesture.openPalm')}
              </Text>
              <Text style={{ fontSize: 13 }}>
                <span style={{ marginRight: 8 }}>🤏</span>
                {t('gesture.pinch')}
              </Text>
              <Text style={{ fontSize: 13 }}>
                <span style={{ marginRight: 8 }}>✊</span>
                {t('gesture.fist')}
              </Text>
            </Space>
          </div>
        </div>
      </Space>
    </Card>
  );
};

export default GestureSettingsTab;
