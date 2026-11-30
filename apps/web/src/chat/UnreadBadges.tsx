import { badgeText } from './unread-cache';

/**
 * 未読数・メンション数のバッジ(FR-401、402)。0 のものは、出さない。99 を超えたら 99+。
 * メンションは、強調して(@つき・別の色)、未読数とは別に出す。読み上げ用に、意味を aria-label で示す。
 */
export function UnreadBadges({ unread, mention }: { unread: number; mention: number }) {
  return (
    <>
      {unread > 0 && (
        <span role="img" aria-label={`未読 ${unread} 件`} className="badge">
          {badgeText(unread)}
        </span>
      )}
      {mention > 0 && (
        <span role="img" aria-label={`メンション ${mention} 件`} className="badge badge-mention">
          @{badgeText(mention)}
        </span>
      )}
    </>
  );
}
