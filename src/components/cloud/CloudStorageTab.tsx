import React, { useState, useEffect, useCallback } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Button,
  Card,
  Tag,
  Space,
  message,
  Spin,
  Empty,
  Segmented,
  Form,
  Input,
  Popconfirm,
  Typography,
  theme,
} from 'antd';
import {
  PlusOutlined,
  DeleteOutlined,
  EditOutlined,
  CheckCircleOutlined,
  ExclamationCircleOutlined,
  CloudSyncOutlined,
  ArrowLeftOutlined,
} from '@ant-design/icons';
import { getAllConnectors, addConnector, updateConnector, deleteConnector } from '../../db';
import type { ConnectorTypeInfo } from '../../types/cloudStorage';
import type { StoredConnector } from '../../types';
import { ConnectorConfigForm } from './ConnectorConfigForm';

const { Text } = Typography;

interface CloudStorageTabProps {
  onSyncComplete?: () => void;
}

type ViewMode = 'list' | 'select' | 'config';

const PRESET_CONNECTORS: Array<{ type: string; name: string; typeInfo: ConnectorTypeInfo }> = [
  {
    type: 'dropbox',
    name: 'Dropbox',
    typeInfo: {
      type: 'dropbox',
      displayName: 'Dropbox',
      description: 'cloudStorage.dropboxDesc',
      authMethods: ['oauth2'],
      requiredSettings: [
        { key: 'appKey', label: 'App Key', type: 'text', required: true, placeholder: 'Your Dropbox App Key' },
      ],
      optionalSettings: [
        { key: 'rootPath', label: 'Sync Path', type: 'text', required: false, placeholder: '/SquirrelReader' },
      ],
    },
  },
  {
    type: 'googledrive',
    name: 'Google Drive',
    typeInfo: {
      type: 'googledrive',
      displayName: 'Google Drive',
      description: 'cloudStorage.googleDriveDesc',
      authMethods: ['oauth2'],
      requiredSettings: [
        { key: 'clientId', label: 'Client ID', type: 'text', required: true, placeholder: 'Your Google Client ID' },
      ],
      optionalSettings: [
        { key: 'rootPath', label: 'Folder Name', type: 'text', required: false, placeholder: 'SquirrelReader' },
      ],
    },
  },
  {
    type: 's3',
    name: 'S3 Compatible',
    typeInfo: {
      type: 's3',
      displayName: 'S3 Compatible',
      description: 'cloudStorage.s3Desc',
      authMethods: ['api_key'],
      requiredSettings: [
        {
          key: 'endpoint',
          label: 'Endpoint URL',
          type: 'url',
          required: true,
          placeholder: 'https://s3.region.amazonaws.com',
        },
        { key: 'bucket', label: 'Bucket Name', type: 'text', required: true, placeholder: 'my-bucket' },
        { key: 'accessKeyId', label: 'Access Key ID', type: 'text', required: true },
        { key: 'secretAccessKey', label: 'Secret Access Key', type: 'password', required: true },
      ],
      optionalSettings: [
        { key: 'region', label: 'Region', type: 'text', required: false, placeholder: 'us-east-1' },
        { key: 'rootPath', label: 'Sync Path', type: 'text', required: false, placeholder: '/SquirrelReader' },
        {
          key: 'forcePathStyle',
          label: 'Force Path-Style URL',
          type: 'boolean',
          required: false,
          description: 'Use path-style URL format if you encounter CORS issues.',
        },
      ],
    },
  },
];

export const CloudStorageTab: React.FC<CloudStorageTabProps> = ({ onSyncComplete }) => {
  const { t } = useTranslation();
  const { token } = theme.useToken();
  const [connectors, setConnectors] = useState<StoredConnector[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [addMode, setAddMode] = useState<'preset' | 'custom'>('preset');
  const [editingConnector, setEditingConnector] = useState<StoredConnector | null>(null);
  const [selectedConnectorType, setSelectedConnectorType] = useState<string>('');
  const [loading, setLoading] = useState(false);

  const [customForm] = Form.useForm();
  const [customValidating, setCustomValidating] = useState(false);
  const [customErrors, setCustomErrors] = useState<string[]>([]);

  const loadConnectors = useCallback(async () => {
    setLoading(true);
    try {
      const storedConnectors = await getAllConnectors();
      setConnectors(storedConnectors);
    } catch (error) {
      console.error('Failed to load connectors:', error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    getAllConnectors()
      .then((storedConnectors) => {
        if (!cancelled) setConnectors(storedConnectors);
      })
      .catch((error) => {
        if (!cancelled) console.error('Failed to load connectors:', error);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleDeleteConnector = useCallback(
    async (connector: StoredConnector) => {
      try {
        await deleteConnector(connector.id);
        message.success(t('cloudStorage.connectorDeleted'));
        await loadConnectors();
        onSyncComplete?.();
      } catch (error) {
        message.error(t('common.error'));
        console.error('Failed to delete connector:', error);
      }
    },
    [t, loadConnectors, onSyncComplete]
  );

  const handleOpenAdd = useCallback(() => {
    setEditingConnector(null);
    setSelectedConnectorType('');
    setAddMode('preset');
    setCustomErrors([]);
    setViewMode('select');
  }, []);

  const handleSelectPresetConnector = useCallback((type: string) => {
    setSelectedConnectorType(type);
    setViewMode('config');
  }, []);

  const handleEditConnector = useCallback((connector: StoredConnector) => {
    setEditingConnector(connector);
    setSelectedConnectorType(connector.type);
    setViewMode('config');
  }, []);

  const handleBackToList = useCallback(() => {
    setViewMode('list');
    setEditingConnector(null);
    setSelectedConnectorType('');
    setCustomErrors([]);
  }, []);

  const handleSaveConnector = useCallback(
    async (connectorData: Omit<StoredConnector, 'id' | 'createdAt'>) => {
      try {
        if (editingConnector) {
          const updated: StoredConnector = {
            ...editingConnector,
            ...connectorData,
            id: editingConnector.id,
            createdAt: editingConnector.createdAt,
          };
          await updateConnector(updated);
          message.success(t('common.success'));
        } else {
          const newConnector: StoredConnector = {
            ...connectorData,
            id: `${connectorData.type}-${Date.now()}`,
            createdAt: new Date().toISOString(),
          };
          await addConnector(newConnector);
          message.success(t('cloudStorage.connectorAdded'));
        }

        handleBackToList();
        await loadConnectors();
        onSyncComplete?.();
      } catch (error) {
        message.error(t('common.error'));
        console.error('Failed to save connector:', error);
      }
    },
    [editingConnector, t, handleBackToList, loadConnectors, onSyncComplete]
  );

  const handleSubmitCustomConnector = async () => {
    try {
      const values = await customForm.validateFields();
      setCustomValidating(true);
      setCustomErrors([]);

      const code: string = values.code;
      const errors: string[] = [];
      if (!code.includes('class')) {
        errors.push(t('cloudStorage.validation.noClass'));
      }
      const dangerousPatterns = [
        { pattern: /\beval\s*\(/, desc: 'eval()' },
        { pattern: /\bdocument\b/, desc: 'document' },
        { pattern: /\bwindow\b/, desc: 'window' },
      ];
      for (const { pattern, desc } of dangerousPatterns) {
        if (pattern.test(code)) {
          errors.push(t('cloudStorage.validation.dangerousPattern', { pattern: desc }));
        }
      }

      if (errors.length > 0) {
        setCustomErrors(errors);
        return;
      }

      await handleSaveConnector({
        name: values.name,
        type: 'custom',
        settings: { code },
        authStatus: 'unauthenticated',
      });
      customForm.resetFields();
    } catch (error) {
      console.error('Custom connector form failed:', error);
    } finally {
      setCustomValidating(false);
    }
  };

  const getAuthStatusTag = (status: string | undefined) => {
    switch (status) {
      case 'authenticated':
        return (
          <Tag color="success" icon={<CheckCircleOutlined />}>
            {t('cloudStorage.authenticated')}
          </Tag>
        );
      case 'authenticating':
        return <Tag color="processing">{t('cloudStorage.authenticating')}</Tag>;
      case 'expired':
        return (
          <Tag color="warning" icon={<ExclamationCircleOutlined />}>
            {t('cloudStorage.expired')}
          </Tag>
        );
      case 'error':
        return <Tag color="error">{t('cloudStorage.error')}</Tag>;
      default:
        return <Tag>{t('cloudStorage.unauthenticated')}</Tag>;
    }
  };

  const getConnectorTypeInfo = (type: string): ConnectorTypeInfo | undefined => {
    return PRESET_CONNECTORS.find((p) => p.type === type)?.typeInfo;
  };

  // Inline Step 2: Select preset or write custom connector (zero nested modals)
  if (viewMode === 'select') {
    return (
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Button type="text" icon={<ArrowLeftOutlined />} onClick={handleBackToList} style={{ paddingLeft: 0 }}>
            {t('common.back')}
          </Button>
          <Segmented
            size="small"
            value={addMode}
            onChange={(val) => setAddMode(val as 'preset' | 'custom')}
            options={[
              { label: t('cloudStorage.presetConnectors'), value: 'preset' },
              { label: t('cloudStorage.customConnector'), value: 'custom' },
            ]}
          />
        </div>

        {addMode === 'preset' ? (
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {PRESET_CONNECTORS.map((item) => (
              <Card
                key={item.type}
                hoverable
                size="small"
                onClick={() => handleSelectPresetConnector(item.type)}
                style={{ borderRadius: token.borderRadiusLG }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <CloudSyncOutlined style={{ fontSize: 24, color: token.colorPrimary }} />
                  <div>
                    <Text strong style={{ display: 'block' }}>
                      {item.name}
                    </Text>
                    <Text type="secondary" style={{ fontSize: token.fontSizeSM }}>
                      {t(item.typeInfo.description)}
                    </Text>
                  </div>
                </div>
              </Card>
            ))}
          </Space>
        ) : (
          <Form form={customForm} layout="vertical">
            <Form.Item
              name="name"
              label={t('cloudStorage.connectorName')}
              rules={[{ required: true, message: t('cloudStorage.validation.nameRequired') }]}
            >
              <Input placeholder={t('cloudStorage.namePlaceholder')} />
            </Form.Item>

            <Form.Item
              name="code"
              label={t('cloudStorage.connectorCode')}
              rules={[{ required: true, message: t('cloudStorage.validation.codeRequired') }]}
            >
              <Input.TextArea
                placeholder={t('cloudStorage.codePlaceholder')}
                rows={8}
                style={{ fontFamily: token.fontFamilyCode, fontSize: 12 }}
              />
            </Form.Item>

            {customErrors.length > 0 && (
              <div style={{ color: token.colorError, marginBottom: 12 }}>
                <strong>{t('cloudStorage.validationErrors')}:</strong>
                <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
                  {customErrors.map((err, index) => (
                    <li key={index}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            <Button type="primary" onClick={handleSubmitCustomConnector} loading={customValidating} block>
              {t('cloudStorage.addConnector')}
            </Button>
          </Form>
        )}
      </Space>
    );
  }

  // Inline Step 3: Configure selected/editing connector right inside Drawer
  if (viewMode === 'config') {
    const typeInfo = getConnectorTypeInfo(selectedConnectorType);
    return (
      <Space direction="vertical" size={14} style={{ width: '100%' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <Button
            type="text"
            icon={<ArrowLeftOutlined />}
            onClick={() => (editingConnector ? handleBackToList() : setViewMode('select'))}
            style={{ paddingLeft: 0 }}
          >
            {t('common.back')}
          </Button>
          <Text strong>
            {editingConnector
              ? t('cloudStorage.edit')
              : t('cloudStorage.config.title', { name: typeInfo?.displayName || selectedConnectorType })}
          </Text>
        </div>

        <ConnectorConfigForm
          key={editingConnector?.id ?? selectedConnectorType}
          visible
          inline
          connectorType={selectedConnectorType}
          connectorTypeInfo={typeInfo}
          editingConnector={editingConnector}
          onSubmit={handleSaveConnector}
          onCancel={handleBackToList}
        />
      </Space>
    );
  }

  // Default View: Connector List
  return (
    <Spin spinning={loading}>
      {connectors.length > 0 ? (
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button type="primary" icon={<PlusOutlined />} onClick={handleOpenAdd}>
              {t('cloudStorage.addConnector')}
            </Button>
          </div>
          {connectors.map((connector) => {
            const typeInfo = getConnectorTypeInfo(connector.type);
            return (
              <Card key={connector.id} size="small" style={{ borderRadius: token.borderRadiusLG }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
                  <Space size={12} align="start">
                    <CloudSyncOutlined style={{ fontSize: 26, color: token.colorPrimary, marginTop: 2 }} />
                    <div>
                      <Space size={8} wrap>
                        <Text strong>{connector.name}</Text>
                        {getAuthStatusTag(connector.authStatus)}
                      </Space>
                      <div style={{ fontSize: token.fontSizeSM, color: token.colorTextSecondary }}>
                        {typeInfo?.displayName || connector.type}
                      </div>
                      {connector.lastSyncAt && (
                        <div style={{ fontSize: 12, color: token.colorTextTertiary }}>
                          {t('cloudStorage.lastSync')}: {new Date(connector.lastSyncAt).toLocaleString()}
                        </div>
                      )}
                    </div>
                  </Space>

                  <Space size={4}>
                    <Button
                      type="text"
                      size="small"
                      icon={<EditOutlined />}
                      onClick={() => handleEditConnector(connector)}
                      aria-label={t('cloudStorage.edit')}
                    />
                    <Popconfirm
                      title={t('cloudStorage.deleteConfirmTitle')}
                      description={t('cloudStorage.deleteConfirmContent', { name: connector.name })}
                      onConfirm={() => void handleDeleteConnector(connector)}
                      okText={t('common.delete')}
                      cancelText={t('common.cancel')}
                      okButtonProps={{ danger: true }}
                    >
                      <Button
                        type="text"
                        size="small"
                        danger
                        icon={<DeleteOutlined />}
                        aria-label={t('common.delete')}
                      />
                    </Popconfirm>
                  </Space>
                </div>
              </Card>
            );
          })}
        </Space>
      ) : (
        <Empty description={t('cloudStorage.noConnectors')} image={Empty.PRESENTED_IMAGE_SIMPLE}>
          <Button type="primary" icon={<PlusOutlined />} onClick={handleOpenAdd}>
            {t('cloudStorage.addConnector')}
          </Button>
        </Empty>
      )}
    </Spin>
  );
};

export default CloudStorageTab;
