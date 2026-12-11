import React, { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Tree, Empty, Button, Input, Typography, Tooltip, Space, theme } from 'antd';
import {
  FileTextOutlined,
  ReadOutlined,
  CloseOutlined,
  BookOutlined,
  SearchOutlined,
  PushpinOutlined,
  PushpinFilled,
} from '@ant-design/icons';
import type { Chapter } from '../types';

interface TableOfContentsProps {
  chapters: Chapter[];
  currentChapterId?: string;
  onSelect: (chapterId: string, anchor?: string) => void;
  onClose?: () => void;
  pinned?: boolean;
  canPin?: boolean;
  onTogglePin?: () => void;
  isDark?: boolean;
}

interface TreeNode {
  title: React.ReactNode;
  key: string;
  icon?: React.ReactNode;
  children?: TreeNode[];
  chapter: Chapter;
  isCurrent?: boolean;
}

const { Title } = Typography;

function containsChapterId(chapter: Chapter, targetId: string): boolean {
  if (chapter.id === targetId) return true;
  if (!chapter.children?.length) return false;
  return chapter.children.some((child) => containsChapterId(child, targetId));
}

function filterChapters(items: Chapter[], query: string): Chapter[] {
  const lower = query.toLowerCase();
  const filtered: Chapter[] = [];

  for (const item of items) {
    const matchedChildren = item.children ? filterChapters(item.children, query) : [];
    const selfMatch = item.title.toLowerCase().includes(lower);
    if (selfMatch || matchedChildren.length > 0) {
      filtered.push({
        ...item,
        children: matchedChildren.length > 0 ? matchedChildren : undefined,
      });
    }
  }

  return filtered;
}

function collectAllParentKeys(items: Chapter[]): string[] {
  const keys: string[] = [];
  for (const item of items) {
    if (item.children?.length) {
      keys.push(item.id);
      keys.push(...collectAllParentKeys(item.children));
    }
  }
  return keys;
}

export const TableOfContents: React.FC<TableOfContentsProps> = ({
  chapters,
  currentChapterId,
  onSelect,
  onClose,
  pinned = false,
  canPin = false,
  onTogglePin,
  isDark = false,
}) => {
  const { t } = useTranslation();
  const { token } = theme.useToken();
  const [userExpandedKeys, setUserExpandedKeys] = useState<Set<string>>(new Set());
  const [searchQuery, setSearchQuery] = useState('');

  const visibleChapters = useMemo(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) return chapters;
    return filterChapters(chapters, trimmed);
  }, [chapters, searchQuery]);

  const treeData = useMemo(() => {
    const convertToTreeData = (items: Chapter[]): TreeNode[] => {
      return items.map((chapter) => {
        const isCurrent = chapter.id === currentChapterId;

        return {
          title: (
            <span
              style={{
                fontWeight: isCurrent ? 600 : 400,
                color: isCurrent ? token.colorPrimary : 'inherit',
              }}
            >
              {isCurrent && <ReadOutlined style={{ marginRight: 6 }} />}
              {chapter.title}
            </span>
          ),
          key: chapter.id,
          icon: <FileTextOutlined style={{ color: isCurrent ? token.colorPrimary : undefined }} />,
          children: chapter.children ? convertToTreeData(chapter.children) : undefined,
          chapter,
          isCurrent,
        };
      });
    };

    return convertToTreeData(visibleChapters);
  }, [visibleChapters, currentChapterId, token.colorPrimary]);

  const autoExpandedKeys = useMemo(() => {
    if (searchQuery.trim()) {
      return collectAllParentKeys(visibleChapters);
    }
    if (!currentChapterId) return [];

    const collectKeys = (items: Chapter[]): string[] => {
      const keys: string[] = [];
      for (const chapter of items) {
        if (chapter.children?.length && containsChapterId(chapter, currentChapterId)) {
          keys.push(chapter.id);
          keys.push(...collectKeys(chapter.children));
        }
      }
      return keys;
    };

    return collectKeys(chapters);
  }, [chapters, visibleChapters, currentChapterId, searchQuery]);

  const expandedKeys = useMemo(() => {
    return Array.from(new Set([...autoExpandedKeys, ...userExpandedKeys]));
  }, [autoExpandedKeys, userExpandedKeys]);

  const handleSelect = (selectedKeys: React.Key[], info: { node: TreeNode }) => {
    if (selectedKeys.length > 0) {
      const href = info.node.chapter.href;
      const hashIdx = href.indexOf('#');
      const anchor = hashIdx >= 0 ? href.slice(hashIdx + 1) : undefined;
      onSelect(info.node.chapter.id, anchor);
    }
  };

  const handleExpand = (keys: React.Key[]) => {
    setUserExpandedKeys(new Set(keys as string[]));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <div
        style={{
          padding: '14px 16px 10px',
          borderBottom: `1px solid ${isDark ? 'rgba(255,248,240,0.08)' : token.colorBorderSecondary}`,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: chapters.length > 0 ? 10 : 0,
          }}
        >
          <Title
            level={5}
            style={{
              margin: 0,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              color: isDark ? '#F5EFE6' : undefined,
            }}
          >
            <BookOutlined />
            {t('reader.toc')}
          </Title>
          <Space size={4}>
            {canPin && onTogglePin && (
              <Tooltip title={pinned ? t('reader.unpinToc') : t('reader.pinToc')}>
                <Button
                  type="text"
                  size="small"
                  icon={pinned ? <PushpinFilled style={{ color: token.colorPrimary }} /> : <PushpinOutlined />}
                  onClick={onTogglePin}
                  aria-label={pinned ? t('reader.unpinToc') : t('reader.pinToc')}
                  style={{ color: isDark ? '#E6DFD5' : undefined }}
                />
              </Tooltip>
            )}
            {onClose && (
              <Tooltip title={t('reader.hideToc')}>
                <Button
                  type="text"
                  size="small"
                  icon={<CloseOutlined />}
                  onClick={onClose}
                  aria-label={t('reader.hideToc')}
                  style={{ color: isDark ? '#E6DFD5' : undefined }}
                />
              </Tooltip>
            )}
          </Space>
        </div>

        {chapters.length > 0 && (
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined style={{ opacity: 0.5 }} />}
            placeholder={t('reader.searchToc')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            style={
              isDark
                ? {
                    backgroundColor: 'rgba(255, 248, 240, 0.08)',
                    borderColor: 'rgba(255, 248, 240, 0.14)',
                    color: '#F5EFE6',
                  }
                : undefined
            }
          />
        )}
      </div>

      <div
        data-gesture-scrollable
        style={{
          flex: 1,
          overflow: 'auto',
          padding: '8px 12px 16px',
        }}
      >
        {visibleChapters.length === 0 ? (
          <Empty
            description={searchQuery.trim() ? t('reader.noTocMatch') : t('reader.noToc')}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ padding: '32px 0' }}
          />
        ) : (
          <Tree
            treeData={treeData}
            expandedKeys={expandedKeys}
            selectedKeys={currentChapterId ? [currentChapterId] : []}
            onSelect={handleSelect}
            onExpand={handleExpand}
            style={{
              backgroundColor: 'transparent',
            }}
            blockNode
            showLine={{ showLeafIcon: false }}
          />
        )}
      </div>
    </div>
  );
};
