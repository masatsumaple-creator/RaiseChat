import { useEffect, useState } from 'react';

/**
 * タブが見えているか(FR-401。既読にするのは、見えているときだけ)。
 * 別のタブ・ウィンドウに移っている間は、false。戻ってきたら、true になる。
 */
export function useTabVisible(): boolean {
  const [visible, setVisible] = useState(
    typeof document === 'undefined' || document.visibilityState === 'visible',
  );
  useEffect(() => {
    const onChange = () => setVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  return visible;
}
