import { useEffect, useRef, useState } from 'react';

type Api = {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(id: string): void;
};
declare global { interface Window { turnstile?: Api } }
let scriptReady: Promise<void> | undefined;
function load(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  return scriptReady ??= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => { scriptReady = undefined; script.remove(); reject(new Error('Turnstile unavailable')); };
    document.head.appendChild(script);
  });
}

export default function Turnstile({ siteKey, onToken }: { siteKey: string; onToken(token: string): void }) {
  const container = useRef<HTMLDivElement>(null);
  const callback = useRef(onToken);
  const [failed, setFailed] = useState(false);
  useEffect(() => { callback.current = onToken; }, [onToken]);
  useEffect(() => {
    let cancelled = false;
    let id: string | undefined;
    setFailed(false);
    callback.current('');
    void load().then(() => {
      if (cancelled || !container.current || !window.turnstile) return;
      id = window.turnstile.render(container.current, {
        sitekey: siteKey, action: 'login', theme: 'auto', size: 'flexible',
        callback: (token: string) => { setFailed(false); callback.current(token); },
        'expired-callback': () => callback.current(''),
        'error-callback': () => { setFailed(true); callback.current(''); },
      });
    }).catch(() => {
      if (!cancelled) setFailed(true);
      callback.current('');
    });
    return () => { cancelled = true; if (id) window.turnstile?.remove(id); };
  }, [siteKey]);
  return (
    <div>
      <div ref={container} aria-label="Cloudflare 人机验证" />
      {failed && (
        <p role="alert" style={{ margin: '6px 0 0', fontSize: 12, color: 'var(--red-11, #dc2626)' }}>
          人机验证组件加载失败，请检查网络连接或刷新页面重试。
        </p>
      )}
    </div>
  );
}
