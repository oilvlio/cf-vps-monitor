import { useEffect, useRef } from 'react';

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
  useEffect(() => { callback.current = onToken; }, [onToken]);
  useEffect(() => {
    let cancelled = false;
    let id: string | undefined;
    callback.current('');
    void load().then(() => {
      if (cancelled || !container.current || !window.turnstile) return;
      id = window.turnstile.render(container.current, {
        sitekey: siteKey, action: 'login', theme: 'auto', size: 'flexible',
        callback: (token: string) => callback.current(token),
        'expired-callback': () => callback.current(''),
        'error-callback': () => callback.current(''),
      });
    }).catch(() => callback.current(''));
    return () => { cancelled = true; if (id) window.turnstile?.remove(id); };
  }, [siteKey]);
  return <div ref={container} aria-label="Cloudflare 人机验证" />;
}
