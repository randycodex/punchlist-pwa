'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';

export default function AreaShortcuts({ onSelect }: { onSelect: (id: string) => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const router = useRouter();
  const [target, setTarget] = useState<{ id: string; name: string; href: string }>();

  useEffect(() => {
    const panel = dialog.current?.parentElement;
    if (!panel) return;
    let timer: number | undefined;
    let startX = 0;
    let startY = 0;
    let suppressed: HTMLElement | null = null;

    function cancel() {
      window.clearTimeout(timer);
    }
    function down(event: PointerEvent) {
      cancel();
      suppressed = null;
      if (!event.isPrimary || event.button !== 0 || !(event.target instanceof Element)) return;
      const card = event.target.closest<HTMLElement>('[data-area-id]');
      const link = card?.querySelector<HTMLAnchorElement>('a[href*="/area/"]');
      if (!card || !link || link.tabIndex < 0) return;
      startX = event.clientX;
      startY = event.clientY;
      timer = window.setTimeout(() => {
        if (!card.isConnected || !card.dataset.areaId) return;
        suppressed = card;
        setTarget({ id: card.dataset.areaId, name: card.querySelector('h3')?.textContent ?? 'Area', href: link.pathname });
        dialog.current?.showModal();
      }, 550);
    }
    function move(event: PointerEvent) {
      if (Math.hypot(event.clientX - startX, event.clientY - startY) > 10) cancel();
    }
    function click(event: MouseEvent) {
      if (event.target instanceof Node && suppressed?.contains(event.target)) {
        event.preventDefault();
        event.stopPropagation();
        suppressed = null;
      }
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    panel.addEventListener('pointerdown', down, options);
    panel.addEventListener('pointermove', move, options);
    panel.addEventListener('scroll', cancel, options);
    window.addEventListener('pointerup', cancel, options);
    window.addEventListener('pointercancel', cancel, options);
    panel.addEventListener('click', click, options);
    return () => {
      cancel();
      controller.abort();
    };
  }, []);

  return (
    <dialog ref={dialog} aria-label="Area actions" className="modal-panel m-auto w-[90%] max-w-sm rounded-3xl p-4 text-inherit backdrop:bg-black/40">
      {target && <form method="dialog" className="grid gap-2">
        <h2 className="break-words px-2 py-1 font-semibold">{target.name}</h2>
        <button className="soft-control min-h-12 rounded-xl" onClick={() => router.push(target.href + '#edit')}>Rename or move</button>
        <button className="soft-control min-h-12 rounded-xl" onClick={() => onSelect(target.id)}>Select area</button>
        <button className="min-h-12">Cancel</button>
      </form>}
    </dialog>
  );
}
