import React, { useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Tree, Empty, Input, Typography, theme } from 'antd';
import { FileTextOutlined, ReadOutlined, BookOutlined, SearchOutlined } from '@ant-design/icons';
import type { Chapter } from '../types';
import { FloatingDragGrip, type DragHandleProps } from './FloatingWidget';

interface TableOfContentsProps {
  chapters: Chapter[];
  currentChapterId?: string;
  onSelect: (chapterId: string, anchor?: string) => void;
  dragHandleProps?: DragHandleProps;
  headerExtra?: React.ReactNode;
}

interface TreeNode {
  title: React.ReactNode;
  key: string;
  icon?: React.ReactNode;
  children?: TreeNode[];
  chapter: Chapter;
  isCurrent?: boolean;
}

const { Text } = Typography;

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
  dragHandleProps,
  headerExtra,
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
      {/* Draggable header */}
      <div
        {...(dragHandleProps ?? {})}
        style={{
          ...(dragHandleProps?.style ?? {}),
          padding: '10px 12px',
          borderBottom: `1px solid ${token.colorBorderSecondary}`,
          flexShrink: 0,
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 8,
            marginBottom: chapters.length > 0 ? 8 : 0,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {dragHandleProps && <FloatingDragGrip dragHandleProps={dragHandleProps} />}
            <BookOutlined style={{ color: token.colorPrimary, fontSize: 14 }} />
            <Text strong style={{ fontSize: 14 }}>
              {t('reader.toc')}
            </Text>
          </div>
          {headerExtra}
        </div>

        {chapters.length > 0 && (
          <Input
            size="small"
            allowClear
            prefix={<SearchOutlined style={{ color: token.colorTextTertiary }} />}
            placeholder={t('reader.searchToc')}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            data-no-drag="true"
          />
        )}
      </div>

      {/* Scrollable TOC Tree */}
      <div
        data-gesture-scrollable
        style={{
          flex: 1,
          overflow: 'auto',
          padding: '8px 10px 12px',
        }}
      >
        {visibleChapters.length === 0 ? (
          <Empty
            description={searchQuery.trim() ? t('reader.noTocMatch') : t('reader.noToc')}
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            style={{ padding: '28px 0' }}
          />
        ) : (
          <Tree
            treeData={treeData}
            expandedKeys={expandedKeys}
            selectedKeys={currentChapterId ? [currentChapterId] : []}
            onSelect={handleSelect}
            onExpand={handleExpand}
            blockNode
            showLine={{ showLeafIcon: false }}
          />
        )}
      </div>
    </div>
  );
};
