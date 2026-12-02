import type { Ref } from 'react';
import { Monitor } from './icons';

export function DesktopToolbar({
  actionsRef,
  onBrowser,
}: {
  actionsRef?: Ref<HTMLDivElement>;
  onBrowser?: () => void;
}) {
  return (
    <header className="desktop-toolbar">
      <div className="desktop-toolbar-actions" ref={actionsRef} />
      {onBrowser && (
        <button
          type="button"
          className="desktop-toolbar-browser"
          aria-label="Show the browser"
          title="Show the browser"
          onClick={onBrowser}
        >
          <Monitor size={16} aria-hidden="true" />
          <span>Browser</span>
        </button>
      )}
    </header>
  );
}
