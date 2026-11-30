// @vitest-environment jsdom
/**
 * XSS の試し: 新しい表示の経路(検索結果の抜粋・スレッドの一覧・通知・メンションの強調)。
 * フェーズ 3 の Markdown の試し(Markdown.test.tsx)に、これらを足す(設計書 §13 T43 (6))。
 * 本文は、どの経路でも、文字として表示し、HTML として解釈しない。
 */
import type {
  ChannelResponse,
  SearchResult,
  ThreadSummary,
  WorkspaceResponse,
} from '@raisechat/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SearchPage } from '../pages/SearchPage';
import { ThreadsPage } from '../pages/ThreadsPage';
import { WorkspaceShell } from '../pages/WorkspaceShell';
import { excerptParts } from '../search/excerpt';
import { json, mockApi, type Handler } from '../test/mock-api';
import { Markdown } from './Markdown';
import { mentionNotificationText } from './notification';

const ME = { id: 'u1', username: 'taro', displayName: '太郎', statusText: '', avatarUrl: null };
const WS: WorkspaceResponse = { id: 'ws1', name: '部屋', role: 'member' };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { __xss?: number }).__xss;
});

const PAYLOADS = [
  '<script>window.__xss = 1</script>',
  '<img src=x onerror="window.__xss = 1">',
  '<a href="javascript:window.__xss=1" onclick="window.__xss = 1">c</a>',
  '<iframe src="https://example.com"></iframe>',
  '<svg onload="window.__xss = 1"></svg>',
  '"><img src=x onerror=window.__xss=1>',
  '<style>body{display:none}</style>',
];

/** 描画された木に、本文由来の危険な要素・属性がない */
function expectInert(root: HTMLElement) {
  expect(
    root.querySelector('script, iframe, style, svg, img, object, embed, form, input'),
  ).toBeNull();
  for (const el of root.querySelectorAll('*')) {
    for (const attr of el.getAttributeNames()) expect(attr).not.toMatch(/^on/i);
    expect(el.getAttribute('href') ?? '').not.toMatch(/^\s*javascript:/i);
  }
  expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
}

const shellRoutes = (): Record<string, Handler> => ({
  'GET /api/me': () => json(200, ME),
  'GET /api/workspaces': () => json(200, [WS]),
  'GET /api/workspaces/ws1': () => json(200, WS),
  'GET /api/workspaces/ws1/channels': () => json(200, []),
  'GET /api/workspaces/ws1/threads': () => json(200, []),
});

function renderAt(path: string, routes: Record<string, Handler>) {
  mockApi({ ...shellRoutes(), ...routes });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/w/:wsId" element={<WorkspaceShell />}>
            <Route path="search" element={<SearchPage />} />
            <Route path="threads" element={<ThreadsPage />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('検索結果の抜粋', () => {
  it.each(PAYLOADS)(
    '本文・投稿者名・チャンネル名の HTML は、文字のまま表示する: %s',
    async (payload) => {
      const result: SearchResult = {
        id: 1,
        channelId: 'c1',
        channelType: 'public',
        channelName: payload,
        peerName: null,
        parentId: null,
        author: { id: 'u9', username: 'hanako', displayName: payload, avatarUrl: null },
        body: `before ${payload} after`,
        createdAt: '2026-01-01T09:00:00.000Z',
        editedAt: null,
      };
      renderAt('/w/ws1/search?q=before', {
        'GET /api/workspaces/ws1/search?q=before': () =>
          json(200, { results: [result], nextCursor: null }),
      });
      const list = await screen.findByRole('list', { name: '検索結果' });
      expectInert(list);
      // 文字として、そのまま見える
      expect(list.textContent).toContain(payload);
      // 抜粋は、前後を切ることがある。見える文字は、本文の一部で、HTML として解釈されていない
      expect(list.querySelector('.search-excerpt')!.textContent).toContain('before ');
    },
  );

  it('検索語が、HTML の断片そのものでも、強調(mark)の中は、文字だけ', async () => {
    const q = '<img src=x onerror=window.__xss=1>';
    const result: SearchResult = {
      id: 1,
      channelId: 'c1',
      channelType: 'public',
      channelName: 'general',
      peerName: null,
      parentId: null,
      author: { id: 'u9', username: 'hanako', displayName: '花子', avatarUrl: null },
      body: `x ${q} y`,
      createdAt: '2026-01-01T09:00:00.000Z',
      editedAt: null,
    };
    renderAt(`/w/ws1/search?q=${encodeURIComponent(q)}`, {
      [`GET /api/workspaces/ws1/search?q=${encodeURIComponent(q)}`]: () =>
        json(200, { results: [result], nextCursor: null }),
    });
    const list = await screen.findByRole('list', { name: '検索結果' });
    expectInert(list);
    expect(within(list).getAllByText(q, { selector: 'mark' })).toHaveLength(1);
  });

  it('excerptParts は、文字列と一致部分の文字だけを返す(HTML を、作らない)', () => {
    for (const payload of PAYLOADS) {
      const parts = excerptParts(`a ${payload} b`, payload.slice(0, 5));
      for (const part of parts) {
        expect(typeof part === 'string' || typeof part.match === 'string').toBe(true);
      }
      // 長い本文は、前後を切り、省略記号をつける。残った文字は、本文の連続した一部
      const joined = parts.map((p) => (typeof p === 'string' ? p : p.match)).join('');
      expect(`a ${payload} b`).toContain(joined.replaceAll('…', ''));
    }
  });
});

describe('スレッドの一覧の抜粋', () => {
  it.each(PAYLOADS)(
    '親の本文・投稿者名・チャンネル名は、文字のまま表示する: %s',
    async (payload) => {
      const thread: ThreadSummary = {
        rootId: 1,
        channelId: 'c1',
        channelType: 'public',
        channelName: payload,
        peerName: null,
        rootBody: payload,
        rootAuthor: { id: 'u9', username: 'hanako', displayName: payload, avatarUrl: null },
        replyCount: 1,
        unreadCount: 0,
        lastReplyId: 2,
        channelMuted: false,
      };
      renderAt('/w/ws1/threads', { 'GET /api/workspaces/ws1/threads': () => json(200, [thread]) });
      const list = await screen.findByRole('list', { name: '参加しているスレッド' });
      expectInert(list);
      expect(list.textContent).toContain(payload.slice(0, 20));
    },
  );
});

describe('通知', () => {
  const channel = (name: string): ChannelResponse => ({
    id: 'c1',
    workspaceId: 'ws1',
    type: 'public',
    name,
    isDefault: false,
    createdBy: null,
    peer: null,
    unreadCount: 0,
    mentionCount: 0,
    muted: false,
  });

  it('通知の文面は、文字列(Notification は、HTML を解釈しない)で、メッセージの本文を含まない', () => {
    for (const payload of PAYLOADS) {
      const text = mentionNotificationText(channel(payload));
      expect(typeof text.title).toBe('string');
      expect(typeof text.body).toBe('string');
      // チャンネル名は、そのまま(エスケープも、解釈もしない)。メッセージの本文は、引数に取らない
      expect(text.body).toBe(`# ${payload}`);
    }
    expect(mentionNotificationText.length).toBe(1);
  });
});

describe('メンションの強調', () => {
  it('強調するのは、応答の mentions にある名前だけ。名前が HTML の断片でも、文字のまま(要素を作らない)', () => {
    const name = '<img src=x onerror=window.__xss=1>';
    const { container } = render(
      <Markdown mentions={[name, 'alice']}>{`hello @${name} and @alice`}</Markdown>,
    );
    expectInert(container);
    // 名前の形によらず、強調の要素の中は、文字だけ(HTML の断片は、要素にならない)
    for (const m of container.querySelectorAll('.mention')) expect(m.children).toHaveLength(0);
    expect([...container.querySelectorAll('.mention')].map((m) => m.textContent)).toContain(
      '@alice',
    );
  });

  it.each(PAYLOADS)('本文が HTML でも、強調は、要素・属性を増やさない: %s', (payload) => {
    const { container } = render(
      <Markdown mentions={['alice']}>{`@alice ${payload} @alice`}</Markdown>,
    );
    expectInert(container);
    expect(container.querySelectorAll('.mention')).toHaveLength(2);
  });

  it('Markdown のリンク・画像の、危険な形も、検索・スレッドの抜粋の経路と同じく、実行されない', () => {
    const { container } = render(
      <Markdown>
        {
          '[a](javascript:window.__xss=1) ![b](javascript:window.__xss=1) <javascript:window.__xss=1>'
        }
      </Markdown>,
    );
    expectInert(container);
    expect(container.querySelector('a')).toBeNull();
  });
});
