import { describe, expect, it } from 'vitest';
import { pathAfterChannelDeleted, pathAfterWorkspaceRemoved } from './realtime-routing';

describe('pathAfterWorkspaceRemoved(キックされたとき。FR-302)', () => {
  it('そのワークスペースの画面にいるなら、ホームへ移す(どの画面でも)', () => {
    expect(pathAfterWorkspaceRemoved('/w/ws1', 'ws1')).toBe('/');
    expect(pathAfterWorkspaceRemoved('/w/ws1/c/ch1', 'ws1')).toBe('/');
    expect(pathAfterWorkspaceRemoved('/w/ws1/members', 'ws1')).toBe('/');
    expect(pathAfterWorkspaceRemoved('/w/ws1/search', 'ws1')).toBe('/');
  });

  it('別のワークスペース・ほかの画面にいるなら、移さない(他のワークスペースは、そのまま使える)', () => {
    expect(pathAfterWorkspaceRemoved('/w/ws2/c/ch1', 'ws1')).toBeNull();
    expect(pathAfterWorkspaceRemoved('/profile', 'ws1')).toBeNull();
    expect(pathAfterWorkspaceRemoved('/', 'ws1')).toBeNull();
    // 前方一致で、別のワークスペースを、取り違えない
    expect(pathAfterWorkspaceRemoved('/w/ws10/c/ch1', 'ws1')).toBeNull();
  });
});

describe('pathAfterChannelDeleted(チャンネルが削除されたとき。FR-303)', () => {
  it('そのチャンネルを開いているなら、ワークスペースの先頭へ移す', () => {
    expect(pathAfterChannelDeleted('/w/ws1/c/ch1', 'ws1', 'ch1')).toBe('/w/ws1');
  });

  it('別のチャンネル・ほかの画面・別のワークスペースなら、移さない', () => {
    expect(pathAfterChannelDeleted('/w/ws1/c/ch2', 'ws1', 'ch1')).toBeNull();
    expect(pathAfterChannelDeleted('/w/ws1/members', 'ws1', 'ch1')).toBeNull();
    expect(pathAfterChannelDeleted('/w/ws2/c/ch1', 'ws1', 'ch1')).toBeNull();
    expect(pathAfterChannelDeleted('/w/ws1/c/ch10', 'ws1', 'ch1')).toBeNull();
  });
});
