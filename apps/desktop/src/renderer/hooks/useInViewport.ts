import { useEffect, useState } from 'react';

/**
 * 元素是否真的落在视口里：`display:none`、被 0 宽容器裁掉、面板撑满后被藏起来的主聊天都算不在。
 * 挂载 ≠ 看得见，不依赖各布局入口逐个上报可见性。没有 IntersectionObserver（测试壳）时一律当作可见。
 */
export function useInViewport(node: Element | null): boolean {
  const [inViewport, setInViewport] = useState(true);
  useEffect(() => {
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      const latest = entries[entries.length - 1];
      if (latest) setInViewport(latest.isIntersecting);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [node]);
  return inViewport;
}
